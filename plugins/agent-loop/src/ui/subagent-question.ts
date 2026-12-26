import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { Link } from '@notrecode/web-plugin/link'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { chipStyles } from '@notrecode/web-plugin/reference-chip'
import { Effect, Option, Schema, Stream } from 'effect'
import { Question, questionsGet } from '../question-contracts.ts'
import { type Asked, SubagentQuestions } from '../subagent-question.ts'
import { KeepPlace } from './keep-place.ts'
import { QuestionAnswer } from './question-answer.ts'
import { questionChanges } from './question-changes.ts'
import { type ToldQuestion, type ToldState, toldQuestions, plainAnswer } from './question-told.ts'

/**
 * What a subagent asks the agent of this thread (`timeline.part:agent-loop.subagent-question`), in the look of a mail
 * from another agent: who asks, each question with its choices, and where it stands. The text the agent reads, with its
 * ids and instructions, is folded away. It only tells: the agent holding the question answers it, and a person answers
 * one that reached them in the form over the composer.
 *
 * Who asks and what travels with the slot (`IslandParams`), or is read from the text of a message stored before the
 * questions had a part of their own. Where each one stands is read, and followed while one is open.
 */

const decodeData = Schema.decodeUnknownOption(Schema.fromJsonString(SubagentQuestions.Data))

/** One question as the server answered for it, or why it could not be read. */
const Standing = Schema.Struct({ id: Schema.String, question: Schema.NullOr(Question), error: Schema.String })
type Standing = typeof Standing.Type

const SubagentQuestionModel = Schema.Struct({
  /** The thread the card stands in: its agent was asked. */
  thread: Schema.String,
  /** Null for a message whose text it cannot read: that text is then drawn as it is. */
  asked: Schema.NullOr(SubagentQuestions.Data),
  text: Schema.String,
  standing: Schema.Array(Standing),
  /** The agent's own text is shown. */
  open: Schema.Boolean,
})
type Model = typeof SubagentQuestionModel.Type

export const SubagentQuestionMessage = UiSchema.TaggedEnum({
  Loaded: { thread: Schema.String, asked: Schema.NullOr(SubagentQuestions.Data), text: Schema.String },
  ReadStanding: { standing: Schema.Array(Standing) },
  ToggledText: {},
  OpenedAsker: { intent: Schema.Literals(['current', 'newTab', 'split']) },
})

const cardOf = (params: Readonly<Record<string, string>>) => {
  const text = params['text'] ?? ''
  return {
    thread: params['threadId'] ?? '',
    asked: Option.getOrNull(Option.orElse(decodeData(params['data'] ?? ''), () => SubagentQuestions.fromText(text))),
    text,
  }
}

/** The questions this card stands for, from the slot's params: decoded once, at mount. */
export class ReadCard extends Command.Service<ReadCard>()('subagent-question/Read', { args: {}, success: SubagentQuestionMessage }) {
  static readonly cardOf = cardOf
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams

      return () => Effect.sync(() => SubagentQuestionMessage.Loaded(cardOf(params)))
    }),
  )
}

/** Where the questions stand, read again as the asking thread's questions change. One that cannot be read says so, alone. */
const followStanding = ([asking, ids]: readonly [string, string]) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient

      return LiveRead.follow({
        changes: questionChanges(asking),
        read: Effect.forEach(
          ids.split(' '),
          id =>
            client.invoke(questionsGet, { id }).pipe(
              Effect.match({
                onSuccess: (question): Standing => ({ id, question, error: '' }),
                onFailure: (error): Standing => ({ id, question: null, error: describeError(error) }),
              }),
            ),
          { concurrency: 4 },
        ).pipe(Effect.map(standing => SubagentQuestionMessage.ReadStanding({ standing }))),
      })
    }),
  )

/** Whether a question can still change: open, or not known. */
const canChange = (model: Model) =>
  model.asked !== null && model.asked.questions.some(({ id }) => (model.standing.find(each => each.id === id)?.question?.status ?? 'open') === 'open')

const answeredWords = (question: Question, thread: string): string => {
  if (question.answer?.via === 'recommended') return 'Applied on its own, no answer in time:'
  if (question.answer?.via !== 'parent') return plainAnswer
  return question.heldBy?.threadId === thread ? 'Answered by this agent:' : 'Answered by the agent above:'
}

const openState = (question: Question, thread: string): ToldState => {
  if (question.heldBy === undefined) return { name: 'passed-up', words: 'Passed up, waiting for a person', waits: true }
  return question.heldBy.threadId === thread
    ? { name: 'waiting', words: 'Waiting for this agent', waits: true }
    : { name: 'passed-up', words: 'Passed up, waiting for the agent above', waits: true }
}

const stateOf = (standing: Standing | undefined, thread: string): ToldState => {
  if (standing === undefined) return { name: 'reading', words: 'Reading where it stands…' }
  const question = standing.question
  // Never "waiting": nobody checked.
  if (question === null) return { name: 'unknown', words: `Where it stands could not be read: ${standing.error}` }
  switch (question.status) {
    case 'open':
      return openState(question, thread)
    case 'answered':
      return {
        name: 'answered',
        words: answeredWords(question, thread),
        ...(question.answer === null ? {} : { said: QuestionAnswer.wordsOf(question.answer) }),
      }
    case 'skipped':
      return { name: 'skipped', words: 'Skipped, no answer given' }
    case 'withdrawn':
      return { name: 'withdrawn', words: `Withdrawn${question.withdrawnReason === undefined ? '' : `: ${question.withdrawnReason}`}` }
    case 'expired':
      return { name: 'expired', words: 'Timed out without an answer' }
  }
}

const styles = {
  /** The rule and gaps of a mail's card (`mailRule` in the threads timeline). */
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 0.5,
    minWidth: 0,
    paddingLeft: 1.5,
    borderLeftWidth: '2px',
    borderLeftStyle: 'solid',
    borderLeftColor: 'field-edge',
    color: 'fg',
  }),
  head: css.class({
    display: 'flex',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 0.75,
    minWidth: 0,
    margin: 0,
    marginBottom: 0.25,
    color: 'fg-muted',
    fontSize: 'xs',
    fontWeight: 'medium',
  }),
  headIcon: css.class({ flex: 'none', width: '14px', height: '14px' }),
  asker: css.class({ minWidth: 0, touch: { minHeight: '44px', alignItems: 'center' } }),
  reason: css.class({ minWidth: 0, overflowWrap: 'anywhere' }),
  fold: css.class({
    alignSelf: 'flex-start',
    minHeight: '24px',
    marginInlineStart: '-6px',
    paddingInline: 0.75,
    border: 0,
    borderRadius: 'sm',
    backgroundColor: 'transparent',
    color: 'fg-subtle',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'focus' },
    phone: { minHeight: '44px' },
    touch: { minHeight: '44px' },
  }),
  text: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs', whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }),
}

const Def = Html.component({ name: 'SubagentQuestionCard', model: SubagentQuestionModel, message: SubagentQuestionMessage, events: IslandEvents })

export const SubagentQuestionNoDeps = Def.make({
  init: $ => $.set({ thread: '', asked: null, text: '', standing: [], open: false }).run(ReadCard.make()),
  update: {
    Loaded: ($, { thread, asked, text }) => $.evolve({ thread, asked, text }),
    // A question already read keeps what it said when a later read of it fails: the next change reads again.
    ReadStanding: ($, { standing }) =>
      $.evolve({
        standing: standing.map(each =>
          each.question === null ? ($.model.standing.find(known => known.id === each.id && known.question !== null) ?? each) : each,
        ),
      }),
    ToggledText: $ => $.evolve({ open: !$.model.open }),
    OpenedAsker: ($, { intent }) => {
      const threadId = $.model.asked?.threadId ?? null
      if (threadId === null) return $
      const title = $.model.asked?.threadTitle
      return $.emit(IslandEvents.RunCommand(Link.command({ command: 'thread.open', input: { threadId, ...(title === undefined ? {} : { title }) } }, intent)))
    },
  },
  subscriptions: $ => {
    const asked = $.model.asked
    return [
      asked !== null &&
        canChange($.model) &&
        Subscription.make('standing', [asked.threadId ?? '', asked.questions.map(question => question.id).join(' ')] as const, followStanding),
    ]
  },
  view: (h, model) => {
    const asked = model.asked
    if (asked === null)
      return h.div.class(styles.card).children(model.text !== '' && h.p.class(styles.text).attr('data-part', 'subagent-text').children(model.text))

    const name = SubagentQuestions.asker(asked)
    const face = [
      h.span.class(classes(iconMasks.chat, chipStyles.icon)).attr('aria-hidden', 'true'),
      h.span.class(chipStyles.label).attr('data-tip', name).children(name),
    ]
    const asker =
      asked.threadId === null
        ? h.span.attr('data-part', 'subagent-asker').children(name)
        : Link.on(
            h.button
              .attr('type', 'button')
              .attr('data-part', 'subagent-asker')
              .attr('aria-label', `Open the thread “${name}”`)
              .class(classes(chipStyles.chip, styles.asker)),
            { as: 'button', activate: intent => SubagentQuestionMessage.OpenedAsker({ intent }) },
          ).children(...face)
    const reason = asked.passedUp?.reason ?? null

    const told = (stored: Asked): ToldQuestion => {
      const standing = model.standing.find(each => each.id === stored.id)
      const held = standing?.question ?? null
      const state = stateOf(standing, model.thread)
      if (held === null) return { id: stored.id, question: stored.question, options: stored.options, selected: [], state }
      // An old text does not say where a label ends and its description starts: what the server holds does.
      return { id: stored.id, question: held.question, options: held.options, preview: held.preview, selected: held.answer?.selected ?? [], state }
    }

    return h.div
      .class(styles.card)
      .attr('data-part', 'subagent-card')
      .onMount(KeepPlace({}))
      .children(
        h.p
          .class(styles.head)
          .attr('data-part', 'subagent-head')
          .children(
            h.span.class(classes(iconMasks.mail, styles.headIcon)).attr('aria-hidden', 'true'),
            asker,
            h.span.class(styles.reason).children(asked.passedUp === undefined ? 'asks' : `asks, passed up${reason === null ? '' : `: ${reason}`}`),
          ),
        toldQuestions(h, { part: 'subagent', questions: asked.questions.map(told) }),
        h.button
          .attr('type', 'button')
          .class(styles.fold)
          .attr('data-part', 'subagent-fold')
          .attr('aria-expanded', model.open ? 'true' : 'false')
          .on('click', SubagentQuestionMessage.ToggledText())
          .children(model.open ? 'Hide what the agent reads' : 'Show what the agent reads'),
        model.open && h.p.class(styles.text).attr('data-part', 'subagent-text').children(model.text),
      )
  },
})

/** Each card reads its own slot's params (`local`): a shared layer would read the first card's for all. */
export const SubagentQuestionCard = SubagentQuestionNoDeps.pipe(Component.provide([ReadCard.layer], { local: true }))

export default { component: SubagentQuestionCard, events: IslandEvents } satisfies IslandModule
