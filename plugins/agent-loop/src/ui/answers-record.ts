import { Command, Component, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { TextKit } from '@notrecode/runtime-contracts/text'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { classes } from '@notrecode/web-plugin/design'
import { stackIcons } from '@notrecode/web-plugin/stack-card'
import { Clock, Effect, Option, Schema } from 'effect'
import { type GivenAnswer, QuestionAnswers } from '../question-answers.ts'
import { KeepPlace } from './keep-place.ts'

/**
 * The answers a person gave (`timeline.part:agent-loop.answers`), in place of the text the agent reads: each question
 * in short, the answer under it and the person's own words under that. Answers in a row are one record; the ones
 * sent before answers had a part are read from their text. No id is drawn: the agent's text keeps them.
 *
 * Everything it draws travels with the slot (`IslandParams`): it reads nothing.
 */

const StoredPart = Schema.Struct({ at: Schema.Number, data: Schema.String, text: Schema.String })
const decodeStoredParts = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(StoredPart)))
const AnswersRecordProps = Schema.Struct({ parts: Schema.optionalKey(Schema.String) })
const decodeData = Schema.decodeUnknownOption(Schema.fromJsonString(QuestionAnswers.Data))

/** One line of the record: an answer, or the raw text of a message it cannot read. */
const Line = Schema.Union([Schema.TaggedStruct('Answer', { answer: QuestionAnswers.Given }), Schema.TaggedStruct('Raw', { text: Schema.String })])
type Line = typeof Line.Type

export const AnswersRecordMessage = UiSchema.TaggedEnum({
  Loaded: { lines: Schema.Array(Line), at: Schema.Number, now: Schema.Number },
  /** A question pressed: its full text and the whole note, or the short line again. */
  ToggledQuestion: { index: Schema.Number },
  /** The fold row pressed: every answer, or the first ones again. */
  ToggledAll: {},
})

const linesOf = (part: { readonly data: string; readonly text: string }): ReadonlyArray<Line> =>
  Option.match(decodeData(part.data), {
    onSome: data => data.answers.map(answer => ({ _tag: 'Answer' as const, answer })),
    onNone: () => [
      Option.match(QuestionAnswers.fromText(part.text), {
        onSome: (answer): Line => ({ _tag: 'Answer', answer }),
        onNone: (): Line => ({ _tag: 'Raw', text: part.text }),
      }),
    ],
  })

/** The lines a record draws from the single part in its slot's params, and when it was sent. */
const recordOf = (params: Readonly<Record<string, string>>) => {
  const single = { at: Number(params['at'] ?? '0'), data: params['data'] ?? '', text: params['text'] ?? '' }
  return { lines: linesOf(single), at: single.at }
}

/** The lines a grouped record draws from its `parts` prop: a broken prop keeps the single record. */
const recordFromParts = (parts: string, fallback: { readonly lines: ReadonlyArray<Line>; readonly at: number }) => {
  const decoded = decodeStoredParts(parts)
  if (Option.isNone(decoded)) return fallback
  return { lines: decoded.value.flatMap(linesOf), at: decoded.value.at(-1)?.at ?? 0 }
}

/** The answers this record stands for, from the slot's params: decoded once, at mount. */
export class ReadAnswers extends Command.Service<ReadAnswers>()('answers-record/Read', { args: {}, success: AnswersRecordMessage }) {
  static readonly recordOf = recordOf
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.map(Clock.currentTimeMillis, now => AnswersRecordMessage.Loaded({ ...recordOf(params), now }))
    }),
  )
}

const isSkipped = (answer: GivenAnswer) => answer.selected.length === 0 && answer.custom === null && !answer.attachments?.length

/** How many of each, one pattern at any length: "3 answered", "8 answered (1 late) · 1 skipped". A folded answer that needs a look is counted here. */
const summaryOf = (answers: ReadonlyArray<GivenAnswer>): string => {
  const automatic = answers.filter(answer => answer.how === 'recommended').length
  const skipped = answers.filter(answer => answer.how !== 'recommended' && isSkipped(answer)).length
  const late = answers.filter(answer => answer.how === 'late' && !isSkipped(answer)).length
  const answered = answers.length - automatic - skipped
  return [
    ...(answered === 0 ? [] : [`${String(answered)} answered${late === 0 ? '' : late === answered ? ' late' : ` (${String(late)} late)`}`]),
    ...(skipped === 0 ? [] : [`${String(skipped)} skipped`]),
    ...(automatic === 0 ? [] : [`${String(automatic)} applied on ${automatic === 1 ? 'its' : 'their'} own`]),
  ].join(' · ')
}

const statusOf = (answer: GivenAnswer): string | undefined => {
  if (answer.how === 'late') return 'Answered late'
  if (answer.how === 'recommended') return 'Applied on its own: no answer in time'
  return undefined
}

/** A folded record shows its first answers, in the order they were asked. One more than that is drawn: it takes the fold row's room. */
const keptOpen = 5

/** The longest note three lines hold, and the longest question drawn whole: among others, and alone. A longer one opens. */
const noteMax = 56
const questionMax = 90
const questionAloneMax = 160

/** The question as its row says it: whole where it fits, for its last sentence alone may point at the ones before it. */
const rowQuestion = (answer: GivenAnswer, alone: boolean) => {
  const whole = answer.question.trim()
  return whole.length <= (alone ? questionAloneMax : questionMax) && !/[\n*`]/u.test(whole) ? whole : QuestionAnswers.shortQuestion(answer)
}

const rowBase = {
  display: 'grid',
  columnGap: 2,
  rowGap: 0.25,
  alignItems: 'baseline',
  alignContent: 'center',
  // The fill of a row under the pointer stands clear of its words; the words keep the heading's edge.
  boxSizing: 'border-box',
  width: 'calc(100% + 16px)',
  marginInline: '-1',
  minHeight: '32px',
  paddingBlock: 0.75,
  paddingInline: 1,
  border: 0,
  borderRadius: 'sm',
  backgroundColor: 'transparent',
  color: 'fg',
  font: 'inherit',
  textAlign: 'left',
  touch: { minHeight: '44px' },
} as const

const styles = {
  record: css.class({
    display: 'flex',
    flexDirection: 'column',
    minWidth: 0,
    boxSizing: 'border-box',
    paddingBlock: 1,
    paddingInline: 1.75,
    borderRadius: 'xl',
    backgroundColor: 'bg-muted',
    color: 'fg',
    fontSize: 'sm',
    paneTight: { paddingInline: 1.25 },
  }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 2, paddingBlock: 0.5, color: 'fg-muted', fontSize: 'xs' }),
  time: css.class({ flex: 'none', fontVariantNumeric: 'tabular-nums' }),
  list: css.class({ display: 'flex', flexDirection: 'column', margin: 0, padding: 0, listStyle: 'none' }),
  item: css.class({ minWidth: 0 }),
  /** Each answer after the first starts under a quiet line. */
  ruled: css.class({ borderTopWidth: '1px', borderTopStyle: 'solid', borderTopColor: 'border' }),
  /** The answer under its question at any width, for one answer and for many: both keep the whole line. */
  row: css.class({ ...rowBase, gridTemplateColumns: 'minmax(0, 1fr)', phone: { minHeight: '44px' } }),
  /** Only a row that opens gives up room for the chevron. */
  rowOpens: css.class({ ...rowBase, gridTemplateColumns: 'minmax(0, 1fr) 14px', phone: { minHeight: '44px' } }),
  pressable: css.class({
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    '& > [data-part="answer-chevron"]': {
      gridColumn: '-2 / -1',
      gridRow: '1',
      alignSelf: 'start',
      marginTop: 0.5,
      width: '14px',
      height: '14px',
      color: 'fg-subtle',
      transform: 'rotate(90deg)',
    },
    '&[aria-expanded="true"] > [data-part="answer-chevron"]': { transform: 'rotate(-90deg)' },
  }),
  question: css.class({
    display: '-webkit-box',
    overflow: 'hidden',
    color: 'fg-muted',
    overflowWrap: 'anywhere',
    $raw: { WebkitLineClamp: '4', WebkitBoxOrient: 'vertical' },
    phone: { fontSize: 'xs' },
  }),
  questionAlone: css.class({ $raw: { WebkitLineClamp: '6' } }),
  questionOpen: css.class({ color: 'fg-muted', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap', phone: { fontSize: 'xs' } }),
  said: css.class({ display: 'flex', flexDirection: 'column', gap: 0.25, minWidth: 0, gridColumn: '1', gridRow: '2' }),
  answer: css.class({ fontWeight: 'medium', overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }),
  skipped: css.class({ color: 'fg-muted', fontStyle: 'italic' }),
  note: css.class({ overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }),
  clamped: css.class({ display: '-webkit-box', overflow: 'hidden', $raw: { WebkitLineClamp: '3', WebkitBoxOrient: 'vertical' } }),
  status: css.class({ color: 'fg-muted', fontSize: 'xs' }),
  raw: css.class({ margin: 0, paddingBlock: 0.5, overflowWrap: 'anywhere', whiteSpace: 'pre-wrap' }),
  more: css.class({
    display: 'flex',
    alignItems: 'center',
    gap: 1,
    width: 'calc(100% + 16px)',
    minHeight: '32px',
    marginInline: '-1',
    paddingInline: 1,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-muted',
    font: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    '& > [data-part="fold-chevron"]': { flex: 'none', width: '14px', height: '14px', color: 'fg-subtle', transform: 'rotate(90deg)' },
    '&[aria-expanded="true"] > [data-part="fold-chevron"]': { transform: 'rotate(-90deg)' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    touch: { minHeight: '44px' },
    phone: { minHeight: '44px' },
  }),
}

const AnswersRecordModel = Schema.Struct({
  lines: Schema.Array(Line),
  at: Schema.Number,
  now: Schema.Number,
  /** The questions open to their full text, by place. */
  open: Schema.Array(Schema.Number),
  all: Schema.Boolean,
})

const Def = Html.component({ name: 'AnswersRecord', props: AnswersRecordProps, model: AnswersRecordModel, message: AnswersRecordMessage, events: IslandEvents })

export const AnswersRecordNoDeps = Def.make({
  init: $ => $.set({ lines: [], at: 0, now: 0, open: [], all: false }).run(ReadAnswers.make()),
  update: {
    Loaded: ($, { lines, at, now }) => $.evolve({ lines, at, now }),
    ToggledQuestion: ($, { index }) =>
      $.evolve({ open: $.model.open.includes(index) ? $.model.open.filter(other => other !== index) : [...$.model.open, index] }),
    ToggledAll: $ => $.evolve({ all: !$.model.all }),
  },
  view: (h, model) => {
    const parts = h.props.parts
    const record = parts === undefined ? { lines: model.lines, at: model.at } : recordFromParts(parts, { lines: model.lines, at: model.at })
    const lines = record.lines
    const answers = lines.flatMap(line => (line._tag === 'Answer' ? [line.answer] : []))
    const alone = lines.length === 1
    const folds = lines.length > keptOpen + 1
    const shown = folds && !model.all ? lines.slice(0, keptOpen) : lines

    const row = (answer: GivenAnswer, index: number) => {
      const asked = rowQuestion(answer, alone)
      const onlyWords = answer.selected.length === 0
      const note = onlyWords ? null : answer.custom
      const status = statusOf(answer)
      const more = asked !== answer.question.trim() || (note ?? '').length > noteMax
      const open = model.open.includes(index)
      const said = isSkipped(answer)
        ? 'Skipped'
        : [...answer.selected, ...(onlyWords && answer.custom ? [answer.custom] : []), ...(answer.attachments ?? []).map(file => file.name ?? file.uri)].join(
            ', ',
          )
      const inside = [
        h.span
          .class(open ? styles.questionOpen : classes(styles.question, alone && styles.questionAlone))
          .attr('data-part', 'answer-question')
          .children(open ? answer.question : asked),
        h.span.class(styles.said).children(
          h.span
            .class(isSkipped(answer) ? styles.skipped : styles.answer)
            .attr('data-part', 'answer-said')
            .children(said),
          note !== null &&
            h.span
              .class(classes(styles.note, !open && styles.clamped))
              .attr('data-part', 'answer-note')
              .children(`“${note}”`),
          status !== undefined && h.span.class(styles.status).attr('data-part', 'answer-status').children(status),
        ),
      ]
      return more
        ? h.button
            .attr('type', 'button')
            .class(classes(styles.rowOpens, styles.pressable))
            .attr('data-part', 'answer-row')
            .attr('aria-expanded', open ? 'true' : 'false')
            .on('click', AnswersRecordMessage.ToggledQuestion({ index }))
            .children(...inside, h.span.class(stackIcons.chevron).attr('data-part', 'answer-chevron').attr('aria-hidden', 'true'))
        : h.div
            .class(styles.row)
            .attr('data-part', 'answer-row')
            .children(...inside)
    }

    return h.div
      .class(styles.record)
      .attr('data-answers', String(answers.length))
      .onMount(KeepPlace({}))
      .children(
        answers.length > 0 &&
          h.div
            .class(styles.head)
            .attr('data-part', 'answers-head')
            .children(
              h.span.children(summaryOf(answers)),
              record.at !== 0 && h.span.class(styles.time).children(TextKit.clock({ at: record.at, now: model.now })),
            ),
        h.ul.class(styles.list).children(
          ...shown.map((line, index) =>
            h.li
              .key(String(index))
              .class(classes(styles.item, index > 0 && styles.ruled))
              .children(line._tag === 'Raw' ? h.p.class(styles.raw).attr('data-part', 'answer-raw').children(line.text) : row(line.answer, index)),
          ),
        ),
        folds &&
          h.div.class(styles.ruled).children(
            h.button
              .attr('type', 'button')
              .class(styles.more)
              .attr('data-part', 'answers-more')
              .attr('data-opens-above', '')
              .attr('aria-expanded', model.all ? 'true' : 'false')
              .on('click', AnswersRecordMessage.ToggledAll())
              .children(
                h.span.class(stackIcons.chevron).attr('data-part', 'fold-chevron').attr('aria-hidden', 'true'),
                model.all ? 'Show less' : `Show ${String(lines.length - keptOpen)} more`,
              ),
          ),
      )
  },
})

/** Each record reads its own slot's params (`local`): a shared layer would read the first record's for all. */
export const AnswersRecord = AnswersRecordNoDeps.pipe(Component.provide([ReadAnswers.layer], { local: true }))

export default { component: AnswersRecord, events: IslandEvents } satisfies IslandModule
