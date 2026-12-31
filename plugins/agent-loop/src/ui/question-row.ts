import type { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { classes } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { stackIcons } from '@notrecode/web-plugin/stack-card'
import { Match } from 'effect'
import { QuestionLine } from '../question-board.ts'
import type { AskAnswer, Question } from '../question-contracts.ts'
import { type PictureOf, QuestionAnswer } from './question-answer.ts'
import type { AskCall } from './question-call.ts'
import { plainAnswer, type ToldQuestion, type ToldState, toldQuestions, toldState } from './question-told.ts'

/**
 * The row of a question in the messages (owner, 2026-12-26): closed, what was asked in plain words and where it stands;
 * opened, each question whole with its choices and its answer. It never answers: an open question has one form, above the
 * composer, and the row follows it.
 */

const unknown: ToldState = { name: 'unknown', words: 'What came of it is not recorded' }
const reading: ToldState = { name: 'reading', words: 'Reading where it stands…' }
const unread: ToldState = { name: 'unknown', words: 'Where it stands could not be read' }

type Settled = Pick<AskAnswer, 'status' | 'selected' | 'custom' | 'via'> & { readonly attachments?: AskAnswer['attachments'] }

/** Where a question stands, from its answer: the same words for a stored one and for one only its call remembers. */
const settledState = (answer: Settled): ToldState => {
  switch (answer.status) {
    case 'open':
      return { name: 'waiting', words: 'Waiting for you', waits: true }
    case 'withdrawn':
      return { name: 'withdrawn', words: 'Withdrawn without an answer' }
    case 'skipped':
      return { name: 'skipped', words: 'Skipped' }
    case 'expired':
      return { name: 'expired', words: 'Timed out without an answer' }
    case 'answered': {
      const words = { parent: 'Answered by the parent agent:', recommended: 'Recommended choice applied:' }
      return { name: 'answered', words: answer.via === undefined ? plainAnswer : words[answer.via], said: QuestionAnswer.wordsOf(answer) }
    }
  }
}

const questionState = (question: Question): ToldState => {
  if (question.status === 'open' && question.heldBy !== undefined) return { name: 'held', words: 'With the parent agent', waits: true }
  const { status, answer } = question
  const { selected, custom, attachments, via } = answer ?? { selected: [], custom: null }
  return settledState({ status, selected, custom, ...(attachments === undefined ? {} : { attachments }), ...(via === undefined ? {} : { via }) })
}

const stateWords = (state: ToldState): string => (state.said === undefined ? state.words : `${state.words} ${state.said}`)

/** What a row draws: its questions, and what came of the whole call when no single question says it. */
interface Told {
  readonly questions: ReadonlyArray<ToldQuestion>
  readonly outcome: ToldState | null
}

/** What the card knows: the stored questions once read, the call the messages hold, and how the read went. */
interface RowModel {
  readonly questions: ReadonlyArray<Question>
  readonly thread: string
  readonly call: AskCall | null
  /** The server holds no question of this call. */
  readonly missing: boolean
  readonly readError: string | null
  readonly opened: boolean
}

const storedTold = (question: Question, thread: string): ToldQuestion => ({
  id: question.id,
  question: question.question,
  options: question.options,
  preview: question.preview,
  selected: question.answer?.selected ?? [],
  state: questionState(question),
  pictures: { files: question.answer?.attachments, threadId: question.threadId ?? thread },
})

/** What became of the whole call, when its answer names no question. */
const callOutcome = (came: AskCall['came']): ToldState | null =>
  Match.valueTags(came, {
    Refused: ({ why }): ToldState =>
      why === '' ? { name: 'refused', words: 'Could not be asked' } : { name: 'refused', words: 'Could not be asked:', said: why },
    Words: ({ text }): ToldState => ({ name: 'told', words: text }),
    Unreadable: () => unknown,
    Nothing: () => null,
    Answers: () => null,
  })

/** An answer the call returned with. One still open then may be answered since: only the server knows. */
const returnedState = (answer: AskAnswer | undefined, model: RowModel): ToldState => {
  if (answer === undefined) return unknown
  if (answer.status !== 'open') return settledState(answer)
  if (model.missing) return unknown
  return model.readError === null ? reading : unread
}

/** The row's content; null while the call is still being asked, or when nothing of it is known. */
const toldOf = (model: RowModel): Told | null => {
  if (model.questions.length > 0) return { questions: model.questions.map(question => storedTold(question, model.thread)), outcome: null }
  const call = model.call
  if (call === null || call.came._tag === 'Nothing') return null
  const answers = call.came._tag === 'Answers' ? call.came.outcome.answers : null
  // What was asked could not be read: the row still says that a question was, and what became of it.
  const asked: AskCall['asked'] = call.asked.length > 0 ? call.asked : (answers ?? [{ question: 'A question' }]).map(({ question }) => ({ question }))
  return {
    questions: asked.map((each, index) => ({
      id: `asked-${String(index)}`,
      question: each.question,
      options: each.options ?? [],
      selected: answers?.[index]?.selected ?? [],
      state: answers === null ? null : returnedState(answers[index], model),
    })),
    outcome: callOutcome(call.came),
  }
}

/** A state among others: "1 answered, 2 waiting for you". */
const counted = new Map([
  ['waiting', 'waiting for you'],
  ['held', 'with the parent agent'],
  ['expired', 'timed out'],
  ['unknown', 'not known'],
  ['reading', 'being read'],
])

/** Where the whole call stands, in one line. */
const summaryOf = (told: Told): ToldState => {
  // The reason waits for the opened row.
  if (told.outcome !== null) return told.outcome.name === 'refused' ? { name: 'refused', words: 'Could not be asked' } : told.outcome
  const states = told.questions.flatMap(({ state }) => (state === null ? [] : [state]))
  const first = states[0] ?? unknown
  if (states.length < 2) return first
  const waits = states.some(state => state.waits === true)
  const names = [...new Set(states.map(state => state.name))]
  if (names.length === 1) return first.name === 'answered' ? { name: 'answered', words: 'Answered' } : first
  return {
    name: waits ? 'waiting' : 'settled',
    words: names.map(name => `${String(states.filter(state => state.name === name).length)} ${counted.get(name) ?? name}`).join(', '),
    waits,
  }
}

/** A question on one line, as plain words: the row is a button, so it holds no link and no Markdown marks. */
const plainLine = (question: string) =>
  QuestionLine.of(question)
    .replaceAll(/\[([^\]]*)\]\([^)]*\)/gu, '$1')
    .replaceAll(/\*\*|`/gu, '')

// The row and its body read as a tool call's own (`toolHead` and `toolBody` in the threads timeline).
const styles = {
  root: css.class({ minWidth: 0, color: 'fg' }),
  row: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    minWidth: 0,
    maxWidth: '100%',
    minHeight: '24px',
    marginLeft: '-1',
    paddingInline: 1,
    paddingBlock: 0,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    fontSize: 'sm',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > [data-part="fold-chevron"]': { flex: 'none', width: '14px', height: '14px', color: 'fg-subtle', transform: 'rotate(90deg)' },
    '&[aria-expanded="true"] > [data-part="fold-chevron"]': { transform: 'rotate(-90deg)' },
    phone: { position: 'relative', '&::after': { content: '""', position: 'absolute', top: '-10px', bottom: '-10px', left: 0, right: 0 } },
  }),
  icon: css.class({ flex: 'none', width: '14px', height: '14px', color: 'fg-subtle' }),
  count: css.class({ flex: 'none', color: 'fg' }),
  dot: css.class({ flex: 'none', width: '2px', height: '2px', marginInline: 0.25, borderRadius: 'xs', backgroundColor: 'fg-subtle' }),
  question: css.class({
    flex: '0 1 auto',
    minWidth: 0,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg',
    phone: { whiteSpace: 'normal', display: '-webkit-box', $raw: { WebkitLineClamp: '2', WebkitBoxOrient: 'vertical' } },
  }),
  // One line of a phone holds the count, the state and two words: there the first of several questions has its own line.
  wraps: css.class({ phone: { flexWrap: 'wrap' } }),
  below: css.class({ phone: { order: 1, flex: '1 0 100%', paddingLeft: 2.5 } }),
  wide: css.class({ phone: { display: 'none' } }),
  beside: css.class({ phone: { maxWidth: '100%' } }),
  state: css.class({
    flex: 'none',
    maxWidth: '45%',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap',
    color: 'fg-subtle',
    fontSize: 'xs',
  }),
  waits: css.class({ color: 'warning-ink' }),
  where: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', color: 'fg-subtle', fontSize: 'xs' }),
  body: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginTop: 0.5,
    marginBottom: 1,
    paddingLeft: 2,
    borderLeftWidth: '1px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'border',
    $raw: { marginLeft: '3px' },
  }),
  alert: css.class({ margin: 0, color: 'danger', fontSize: 'sm' }),
}

interface RowOptions<M> {
  readonly model: RowModel
  readonly toggled: M
  /** What a press on a picture of a stored question does, by the question's id. */
  readonly pictureOf?: (id: string) => PictureOf<M> | undefined
}

const questionRow = <M>(h: Html.H<M>, options: RowOptions<M>) => {
  const { model } = options
  const told = toldOf(model)
  if (told === null) return null
  const state = summaryOf(told)
  const first = plainLine(told.questions[0]?.question ?? '')
  const count = told.questions.length > 1 ? `${String(told.questions.length)} questions` : null
  // One question, or a call told as a whole, says how it ended in the body.
  const ended = count !== null && told.outcome === null && state.waits !== true
  const waiting = told.questions.filter(each => each.state?.name === 'waiting').length
  const dot = (wide = false) => h.span.class(classes(styles.dot, wide && styles.wide)).attr('aria-hidden', 'true')
  const stands = () =>
    h.span
      .class(classes(...(model.opened ? [styles.where] : [styles.state, count !== null && styles.beside]), state.waits === true && styles.waits))
      .attr('data-answer', state.waits === true ? undefined : '')
      .children(stateWords(state))
  const closed = [
    count !== null && h.span.class(styles.count).children(count),
    count !== null && dot(),
    h.span.class(classes(styles.question, count !== null && styles.below)).children(first),
    dot(count !== null),
    stands(),
  ]
  return h.section
    .attr('data-question', state.name)
    .attr('aria-label', count === null ? 'Question from the agent' : 'Questions from the agent')
    .class(styles.root)
    .children(
      h.button
        .attr('type', 'button')
        .attr('data-question-call', '')
        .attr('aria-expanded', model.opened ? 'true' : 'false')
        .attr('aria-label', [...(count === null ? [] : [count]), first, stateWords(state)].join(' · '))
        .class(classes(styles.row, count !== null && styles.wraps))
        .on('click', options.toggled)
        .children(
          h.span.class(classes(iconMasks.chat, styles.icon)).attr('aria-hidden', 'true'),
          // Opened, the body says each question and its state; where to answer is said once.
          ...(model.opened
            ? [
                h.span.class(styles.count).children(count ?? 'Question'),
                waiting > 0 && dot(),
                waiting > 0 && h.span.class(styles.where).children('Answer in the form below'),
                ended && dot(),
                ended && stands(),
              ]
            : closed),
          h.span.class(stackIcons.chevron).attr('data-part', 'fold-chevron').attr('aria-hidden', 'true'),
        ),
      model.opened &&
        h.div
          .class(styles.body)
          .children(
            toldQuestions(h, { part: 'asked', questions: told.questions, ...(options.pictureOf === undefined ? {} : { pictureOf: options.pictureOf }) }),
            told.outcome !== null && toldState(h, { part: 'asked', state: told.outcome }),
          ),
      model.readError !== null && h.p.attr('role', 'alert').class(styles.alert).children(model.readError),
    )
}

/** The row of a question in the messages, and the words it shares with the forms. */
export class QuestionCallRow {
  /** The row, or null when there is nothing to tell yet. */
  static readonly view = questionRow
  /** Where a stored question stands, in words. */
  static readonly standing = (question: Question): string => stateWords(questionState(question))
}
