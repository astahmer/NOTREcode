import { Command, Component, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { KernelClient } from '@notrecode/web-plugin/client'
import { classes } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { InlineMarkdown } from '@notrecode/web-plugin/markdown'
import { stackCard, stackIcons } from '@notrecode/web-plugin/stack-card'
import { Duration, Effect, Option, Result, Schema, Stream } from 'effect'
import { QuestionLine } from '../question-board.ts'
import { Question, questionsAnswer, questionsBatch, questionsPending, questionsWatch } from '../question-contracts.ts'
import { QuestionAnswer } from './question-answer.ts'
import { AnswerOverlay, type PressedAnswer } from './answer-overlay.ts'

/**
 * The ask-the-user card under a `questions.ask` tool row (`timeline.card:questions.ask`): the questions the call asked
 * (one, or a batch drawn as one form with a pager), their previews in sandboxed frames, and the composer the Questions
 * panel's open row draws (`QuestionAnswer.form`), so a question answers the same way in the timeline and in the panel.
 * The slot passes `{ threadId, callId }`.
 *
 * A thread has one form (t3code's composer queue of pending inputs, one panel in ask order): the newest card still
 * waiting gathers every question waiting on the person in its thread, the thread's own and those its subagents passed
 * up, oldest first; an older waiting card shows its questions as waiting in that form. Each card follows
 * `questions.watch`, so a later ask or an answer given elsewhere redraws it.
 *
 * The same island docks above the composer (`thread.composer.dock`, params `{ threadId }` with no call): the form there
 * holds what waits on the person that the thread's end does not already show (`dockHolds`).
 */

const Draft = Schema.Struct({ selected: Schema.Array(Schema.String), custom: Schema.String })
type Draft = typeof Draft.Type
const EMPTY_DRAFT: Draft = { selected: [], custom: '' }

/** The browser key a half-typed answer is kept under, so a page refresh on the same question restores it. */
const draftKey = (questionId: string) => `notrecode.question-card.draft.${questionId}`
const decodeDraft = Schema.decodeUnknownOption(Schema.fromJsonString(Draft))
const savedDraft = (questionId: string): Draft | undefined => {
  const raw = globalThis.localStorage?.getItem(draftKey(questionId))
  return raw == null ? undefined : Option.getOrUndefined(decodeDraft(raw))
}
const saveDraft = (questionId: string, draft: Draft) => {
  globalThis.localStorage?.setItem(draftKey(questionId), JSON.stringify(draft))
}
const skipKey = (questionId: string) => `notrecode.question-card.skipped.${questionId}`
const savedSkip = (questionId: string): boolean => globalThis.localStorage?.getItem(skipKey(questionId)) === 'true'
const saveSkip = (questionId: string, skipped: boolean) => {
  if (skipped) globalThis.localStorage?.setItem(skipKey(questionId), 'true')
  else globalThis.localStorage?.removeItem(skipKey(questionId))
}
const forgetDraft = (questionId: string) => {
  globalThis.localStorage?.removeItem(draftKey(questionId))
  globalThis.localStorage?.removeItem(skipKey(questionId))
}

export const QuestionCardMessage = UiSchema.TaggedEnum({
  /** The call's questions, and with them what waits on the person in its thread (`pending`) and that thread's id. */
  Loaded: {
    questions: Schema.Array(Question),
    pending: Schema.optionalKey(Schema.Array(Question)),
    thread: Schema.optionalKey(Schema.String),
    dock: Schema.optionalKey(Schema.Boolean),
  },
  Reloaded: {
    questions: Schema.Array(Question),
    pending: Schema.optionalKey(Schema.Array(Question)),
    thread: Schema.optionalKey(Schema.String),
    dock: Schema.optionalKey(Schema.Boolean),
    error: Schema.NullOr(Schema.String),
  },
  /** The call's questions as every view draws them now: the last read with each pressed answer on top. */
  WatchedBatch: { questions: Schema.Array(Question) },
  /** What waits on the person in the card's thread, as every view draws it now. */
  WatchedPending: { pending: Schema.Array(Question) },
  Failed: { error: Schema.String },
  /** A question of this card's thread changed: read the form again. */
  Changed: {},
  Toggled: { id: Schema.String, label: Schema.String },
  Typed: { id: Schema.String, text: Schema.String },
  Stepped: { index: Schema.Number },
  SkippedQuestion: { id: Schema.String },
  Submitted: {},
  Skipped: {},
  UseReply: { id: Schema.String, messageId: Schema.String },
  Folded: {},
})

/** An open question the person answers now: not one the parent agent still holds. */
const waitsOnPerson = (question: Question) => question.status === 'open' && question.heldBy === undefined

/**
 * The slot's call's questions in ask order, and, while one of them waits on the person, everything waiting on them in
 * the thread: a thread that cannot be read for it leaves the form to the call's own questions.
 */
/**
 * What the dock above the composer holds: an ask that does not stop its agent (`wait: false`), whose card scrolls away
 * as the agent works on, and one a subagent passed up from another thread, which has no card here. A waiting ask of the
 * thread itself ends the timeline, its card and the run's card already sit above the composer.
 */
export const dockHolds = (options: { readonly question: Question; readonly thread: string }) =>
  waitsOnPerson(options.question) &&
  (options.question.detached === true || (options.question.threadId !== null && options.question.threadId !== options.thread))

const readForm = Effect.fn('question form read')(function* (client: KernelClient['Service'], params: Readonly<Record<string, string>>) {
  const thread = params['threadId'] ?? ''
  if (params['callId'] === undefined) {
    // A new thread's draft has no thread yet; a read that fails leaves the dock empty rather than an error above the composer.
    const waiting =
      thread === ''
        ? []
        : yield* AnswerOverlay.drawnRead(client, questionsPending, { threadId: thread }).pipe(Effect.orElseSucceed((): ReadonlyArray<Question> => []))
    const docked = waiting.filter(question => dockHolds({ question, thread }))
    return { questions: docked, pending: docked, thread, dock: true }
  }
  const questions = yield* AnswerOverlay.drawnRead(client, questionsBatch, { threadId: thread, callId: params['callId'] ?? '' })
  const pending =
    thread === '' || !questions.some(waitsOnPerson)
      ? []
      : yield* AnswerOverlay.drawnRead(client, questionsPending, { threadId: thread }).pipe(Effect.orElseSucceed((): ReadonlyArray<Question> => []))

  return { questions, pending, thread }
})

/** A card's pressed answer: the card's own thread and call are where every view of it reads the question. */
const pressedOf = (options: { readonly params: Readonly<Record<string, string>>; readonly id: string; readonly draft: Draft }): PressedAnswer => ({
  id: options.id,
  threadId: (options.params['threadId'] ?? '') === '' ? null : (options.params['threadId'] ?? null),
  callId: options.params['callId'] ?? null,
  selected: options.draft.selected,
  custom: options.draft.custom.trim(),
})

/** The questions the slot's `questions.ask` call asked, with its thread's waiting form, read at mount and on each change. */
export class ReadQuestion extends Command.Service<ReadQuestion>()('question-card/Read', { args: {}, success: QuestionCardMessage, mode: 'switch' }) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const client = yield* KernelClient

      return () =>
        readForm(client, params).pipe(
          Effect.match({
            onSuccess: form => QuestionCardMessage.Loaded(form),
            onFailure: error => QuestionCardMessage.Failed({ error: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * `questions.answer` for one question: the draft, a skip (nothing chosen), or the agent's proposed reply confirmed by
 * its message id. The questions as they stand after the answer comes back, so the card settles on what the kernel stored.
 */
export class AnswerQuestion extends Command.Service<AnswerQuestion>()('question-card/Answer', {
  args: { id: Schema.String, draft: Draft, fromMessageId: Schema.optionalKey(Schema.String) },
  success: QuestionCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      return input =>
        AnswerOverlay.answerOptimistically({
          client,
          answers: [pressedOf({ params, id: input.id, draft: input.draft })],
          write: client.invoke(
            questionsAnswer,
            input.fromMessageId === undefined
              ? QuestionAnswer.inputOf({ id: input.id, draft: input.draft })
              : { id: input.id, fromMessageId: input.fromMessageId },
          ),
        }).pipe(
          Effect.match({
            onSuccess: question => QuestionCardMessage.Loaded({ questions: [question] }),
            onFailure: error => QuestionCardMessage.Failed({ error: describeError(error) }),
          }),
        )
    }),
  )
}

/**
 * `questions.answer` for one form carrying a whole batch: every open question is answered or skipped, oldest asked first,
 * and the reloaded batch comes back settled. Nothing is posted into the thread: the wait returns the answers to the call.
 */
export class AnswerQuestions extends Command.Service<AnswerQuestions>()('question-card/AnswerBatch', {
  args: {
    entries: Schema.Array(Schema.Struct({ id: Schema.String, draft: Draft, skip: Schema.Boolean })),
  },
  success: QuestionCardMessage,
}) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams

      return input =>
        Effect.gen(function* () {
          const skipping = (entry: (typeof input.entries)[number]) => entry.skip || !QuestionAnswer.ready(entry.draft)
          const outcomes = yield* AnswerOverlay.answerOptimistically({
            client,
            answers: input.entries.map(entry => pressedOf({ params, id: entry.id, draft: skipping(entry) ? EMPTY_DRAFT : entry.draft })),
            write: Effect.forEach(input.entries, entry =>
              client
                .invoke(questionsAnswer, skipping(entry) ? { id: entry.id } : QuestionAnswer.inputOf({ id: entry.id, draft: entry.draft }))
                .pipe(Effect.result),
            ),
          })
          const answered = outcomes.flatMap(outcome => (Result.isSuccess(outcome) ? [outcome.success] : []))
          const failure = outcomes.find(outcome => Result.isFailure(outcome))
          // A partial submit (one entry already answered elsewhere) still reloads the whole form, so it settles on what the
          // store holds instead of leaving the person with stale open rows.
          const reloaded = yield* readForm(client, params).pipe(
            Effect.orElseSucceed(() => ({ questions: answered, pending: [], thread: params['threadId'] ?? '' })),
          )
          const form = reloaded.questions.length > 0 ? reloaded : { ...reloaded, questions: answered }
          if (failure !== undefined && Result.isFailure(failure)) return QuestionCardMessage.Reloaded({ ...form, error: describeError(failure.failure) })

          return QuestionCardMessage.Loaded(form)
        })
    }),
  )
}

// One surface (DESIGN.md principle 15): the card is the only box; its choices are plain rows inside its padding.
const styles = {
  card: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    marginTop: 0.5,
    marginBottom: 1,
    padding: 1.5,
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    borderRadius: 'md',
    backgroundColor: 'bg-raised',
    color: 'fg',
    overflow: 'hidden',
  }),
  /** Above the composer: the stack's card with the form's own spacing; the stack scrolls a tall form. */
  dock: css.class({
    display: 'flex',
    flexDirection: 'column',
    gap: 1,
    paddingBlock: 1,
    paddingInline: 1.5,
    color: 'fg',
    // A preview reads at a glance here and leaves the choices on screen; the timeline card draws it at full height.
    '& iframe': { height: '160px' },
  }),
  trail: css.class({ display: 'flex', flex: 'none', alignItems: 'center', gap: 1 }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, minWidth: 0 }),
  foldedEyebrow: css.class({ flexWrap: 'nowrap', overflow: 'hidden', flex: 1 }),
  foldedLine: css.class({ minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontSize: 'sm' }),
  fold: css.class({
    display: 'inline-flex',
    flex: 'none',
    alignItems: 'center',
    justifyContent: 'center',
    alignSelf: 'center',
    minWidth: '28px',
    minHeight: '28px',
    borderRadius: 'sm',
    borderWidth: 0,
    backgroundColor: 'transparent',
    color: 'fg-muted',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover', color: 'fg' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minWidth: '44px', minHeight: '44px' },
  }),
  eyebrow: css.class({ display: 'flex', alignItems: 'baseline', flexWrap: 'wrap', gap: 1, minWidth: 0 }),
  header: css.class({ fontSize: 'xs', fontWeight: 'medium', color: 'fg-muted', minWidth: 0, overflowWrap: 'anywhere' }),
  /** The subagent thread a gathered question came from, in the header's own type. */
  origin: css.class({ fontSize: 'xs', color: 'fg-muted', minWidth: 0, overflowWrap: 'anywhere' }),
  progress: css.class({ flex: 'none', fontSize: 'xs', color: 'fg-muted', fontVariantNumeric: 'tabular-nums' }),
  prompt: css.class({ margin: 0, fontWeight: 'medium', overflowWrap: 'anywhere' }),
  settled: css.class({ margin: 0, color: 'fg-muted', fontSize: 'sm', overflowWrap: 'anywhere' }),
  settledList: css.class({ display: 'flex', flexDirection: 'column', gap: 0.5 }),
  skipped: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  footer: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '32px', phone: { minHeight: '44px' } }),
  pager: css.class({ display: 'flex', alignItems: 'center', gap: 1, marginInlineEnd: 'auto' }),
  alert: css.class({ margin: 0, color: 'danger', fontSize: 'sm' }),
  action: css.class({
    minHeight: '32px',
    minWidth: '28px',
    paddingInline: 1.5,
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'border',
    backgroundColor: 'transparent',
    color: 'fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { backgroundColor: 'bg-hover' },
    '&[disabled]': { opacity: 0.5, cursor: 'default' },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: '44px', minWidth: '44px', fontSize: 'sm' },
  }),
  primary: css.class({
    minHeight: '32px',
    minWidth: '28px',
    paddingInline: 1.5,
    borderRadius: 'sm',
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: 'accent',
    backgroundColor: 'accent',
    color: 'accent-fg',
    font: 'inherit',
    fontSize: 'xs',
    cursor: 'pointer',
    _hover: { opacity: 0.9 },
    '&[disabled]': { borderColor: 'border', backgroundColor: 'bg-muted', color: 'fg-subtle', cursor: 'default', _hover: { opacity: 1 } },
    _focusVisible: { outlineWidth: '2px', outlineStyle: 'solid', outlineColor: 'accent' },
    phone: { minHeight: '44px', minWidth: '44px', fontSize: 'sm' },
  }),
}

/** What a settled question reads as: its answer in words and who gave it, or why none came; null while it waits. */
const settledText = (question: Question): string | null => {
  if (question.status === 'open') return null
  if (question.status === 'withdrawn') return 'Withdrawn without an answer'
  if (question.status === 'skipped') return 'Skipped'
  if (question.status === 'expired') return 'Expired without an answer'
  const words = question.answer === null ? '' : QuestionAnswer.wordsOf(question.answer)
  if (question.answer?.via === 'parent') return `Answered by the parent agent: ${words}`
  if (question.answer?.via === 'recommended') return `Recommended choice applied: ${words}`
  return `Answered: ${words}`
}

/** Where an open question of this card waits when it is not answered here: with the parent agent, or in a later form. */
const waitingText = (question: Question) => (question.heldBy === undefined ? 'Waiting' : 'With the parent agent')

const labelOf = (question: Question) => (question.header === undefined || question.header === '' ? question.question : question.header)

const mergedQuestions = (existing: ReadonlyArray<Question>, incoming: ReadonlyArray<Question>): ReadonlyArray<Question> => {
  if (existing.length === 0) return incoming
  const byId = new Map(incoming.map(question => [question.id, question]))
  const known = new Set(existing.map(question => question.id))
  return [...existing.map(question => byId.get(question.id) ?? question), ...incoming.filter(question => !known.has(question.id))]
}

const draftOf = (model: { readonly drafts: Readonly<Record<string, Draft>> }, id: string): Draft => model.drafts[id] ?? EMPTY_DRAFT

const batchOf = (question: Question) => question.batch?.id ?? question.id

/**
 * The questions this card's form answers, oldest ask first. The card whose call holds the newest question waiting on the
 * person gathers the whole thread's (`pending`); an older card answers nothing here, since a later card holds the form.
 */
const formOf = (model: {
  readonly questions: ReadonlyArray<Question>
  readonly pending: ReadonlyArray<Question>
  readonly thread: string
  readonly dock: boolean
}): ReadonlyArray<Question> => {
  // A question the dock holds is answered only there; the timeline card keeps its one waiting line.
  const answersHere = (question: Question) =>
    model.dock || (question.onRunCard !== true && (model.thread === '' || !dockHolds({ question, thread: model.thread })))
  const own = model.questions.filter(question => waitsOnPerson(question) && answersHere(question))
  if (own.length === 0) return []
  const batches = new Set(model.questions.map(batchOf))
  const pending = model.pending.filter(answersHere)
  const newest = pending.at(-1)
  if (newest === undefined) return own
  if (!batches.has(batchOf(newest))) return []
  const listed = new Set(pending.map(question => question.id))
  return [...pending, ...own.filter(question => !listed.has(question.id))]
}

/** A question the form may hold: the call's own or one the thread gathered into it. */
const findQuestion = (model: { readonly questions: ReadonlyArray<Question>; readonly pending: ReadonlyArray<Question> }, id: string) =>
  model.questions.find(each => each.id === id) ?? model.pending.find(each => each.id === id)

const resolvedOf = (model: { readonly drafts: Readonly<Record<string, Draft>>; readonly skipped: Readonly<Record<string, boolean>> }, question: Question) =>
  model.skipped[question.id] === true || QuestionAnswer.ready(draftOf(model, question.id))

const QuestionCardModel = Schema.Struct({
  questions: Schema.Array(Question),
  /** What waits on the person in the card's thread, oldest ask first: the form the newest waiting card gathers. */
  pending: Schema.Array(Question),
  thread: Schema.String,
  drafts: Schema.Record(Schema.String, Draft),
  skipped: Schema.Record(Schema.String, Schema.Boolean),
  index: Schema.Number,
  busy: Schema.Boolean,
  error: Schema.NullOr(Schema.String),
  /** Drawn above the composer (no call): it holds only what waits, and folds to one line. */
  dock: Schema.Boolean,
  folded: Schema.Boolean,
})

/**
 * The model after a read: the call's questions merged over what the card had, the thread's waiting form, and a draft
 * (kept in the browser) for each question the form may answer; a settled question drops its draft.
 */
const settledForm = (
  model: typeof QuestionCardModel.Type,
  loaded: {
    readonly questions: ReadonlyArray<Question>
    readonly pending?: ReadonlyArray<Question>
    readonly thread?: string
    readonly dock?: boolean
    /** A guess (`watched`) settled them, not a read: a refused answer takes it back, so the drafts stay for a retry. */
    readonly guessed?: boolean
  },
) => {
  const dock = loaded.dock ?? model.dock
  // The dock drops an answered question: what it holds is only what still waits.
  const questions = dock ? loaded.questions : mergedQuestions(model.questions, loaded.questions)
  const pending = loaded.pending ?? []
  const drafts: Record<string, Draft> = {}
  const skipped: Record<string, boolean> = {}
  for (const question of [...questions, ...pending]) {
    if (question.status !== 'open') {
      if (loaded.guessed !== true) forgetDraft(question.id)
      if (loaded.guessed === true && model.drafts[question.id] !== undefined) drafts[question.id] = model.drafts[question.id] ?? EMPTY_DRAFT
      continue
    }
    drafts[question.id] = savedDraft(question.id) ?? model.drafts[question.id] ?? EMPTY_DRAFT
    skipped[question.id] = model.skipped[question.id] ?? savedSkip(question.id)
  }
  const thread = loaded.thread ?? model.thread
  const openCount = formOf({ questions, pending, thread, dock }).length
  const index = Math.min(model.index, Math.max(0, openCount - 1))
  return { questions, pending, thread, dock, drafts, skipped, index }
}

/** The call's questions and the thread's waiting form as every view of them draws them: a pressed answer shows here at once. */
const watchForm = ([thread, dock]: readonly [string, boolean]) =>
  Stream.unwrap(
    Effect.gen(function* () {
      const client = yield* KernelClient
      const params = yield* IslandParams
      const callId = params['callId']
      const pending = AnswerOverlay.watched(client, questionsPending, { threadId: thread }).pipe(
        Stream.map(each => QuestionCardMessage.WatchedPending({ pending: each })),
      )
      if (dock || callId === undefined) return pending
      const batch = AnswerOverlay.watched(client, questionsBatch, { threadId: thread, callId }).pipe(
        Stream.map(questions => QuestionCardMessage.WatchedBatch({ questions })),
      )

      return Stream.merge(batch, pending)
    }),
  )

/** Each write to a question shown in `thread` (asked, answered, passed up), settled into one read per burst. */
const watchThread = ([thread]: readonly [string]) =>
  Stream.unwrap(KernelClient.use(client => Effect.succeed(client.stream(questionsWatch, { threadId: thread })))).pipe(
    Stream.debounce(Duration.millis(150)),
    Stream.map(() => QuestionCardMessage.Changed()),
    Stream.catch(() => Stream.empty),
  )

const Def = Html.component({ name: 'QuestionCard', model: QuestionCardModel, message: QuestionCardMessage, events: IslandEvents })

export const QuestionCardNoDeps = Def.make({
  init: $ =>
    $.set({ questions: [], pending: [], thread: '', drafts: {}, skipped: {}, index: 0, busy: false, error: null, dock: false, folded: false }).run(
      ReadQuestion.make(),
    ),
  subscriptions: $ => [
    $.model.thread !== '' &&
      ($.model.dock || $.model.questions.some(question => question.status === 'open')) &&
      Subscription.make('questions', [$.model.thread] as const, watchThread),
    $.model.thread !== '' && Subscription.make('form', [$.model.thread, $.model.dock] as const, watchForm),
  ],
  update: {
    Loaded: ($, loaded) => $.evolve({ ...settledForm($.model, loaded), busy: false, error: null }),
    Reloaded: ($, loaded) => $.evolve({ ...settledForm($.model, loaded), busy: false, error: loaded.error }),
    WatchedBatch: ($, { questions }) => ($.model.dock ? $ : $.evolve(settledForm($.model, { questions, pending: $.model.pending, guessed: true }))),
    WatchedPending: ($, { pending }) => {
      if (!$.model.dock) return $.evolve(settledForm($.model, { questions: $.model.questions, pending, guessed: true }))
      const docked = pending.filter(question => dockHolds({ question, thread: $.model.thread }))
      return $.evolve(settledForm($.model, { questions: docked, pending: docked, guessed: true }))
    },
    Failed: ($, { error }) => $.evolve({ busy: false, error }),
    // A submit in flight settles the form itself: a change it caused must not redraw the form under the person's press.
    Changed: $ => ($.model.busy ? $ : $.run(ReadQuestion.make())),
    Toggled: ($, { id, label }) => {
      const question = findQuestion($.model, id)
      if (question === undefined) return $
      const draft = {
        ...draftOf($.model, id),
        selected: QuestionAnswer.toggled({ selected: draftOf($.model, id).selected, multiSelect: question.multiSelect, label }),
      }
      saveDraft(id, draft)
      saveSkip(id, false)
      return $.evolve({ drafts: { ...$.model.drafts, [id]: draft }, skipped: { ...$.model.skipped, [id]: false } })
    },
    Typed: ($, { id, text }) => {
      const draft = { ...draftOf($.model, id), custom: text }
      saveDraft(id, draft)
      saveSkip(id, false)
      return $.evolve({ drafts: { ...$.model.drafts, [id]: draft }, skipped: { ...$.model.skipped, [id]: false } })
    },
    Stepped: ($, { index }) => {
      const open = formOf($.model)
      const next = Math.min(Math.max(0, index), Math.max(0, open.length - 1))
      return $.evolve({ index: next })
    },
    SkippedQuestion: ($, { id }) => {
      if ($.model.busy) return $
      const open = formOf($.model)
      const position = open.findIndex(question => question.id === id)
      if (position === -1) return $
      const next = Math.min(position + 1, open.length - 1)
      saveSkip(id, true)
      return $.evolve({ skipped: { ...$.model.skipped, [id]: true }, index: next })
    },
    Submitted: $ => {
      if ($.model.busy) return $
      const open = formOf($.model)
      if (open.length === 0) return $
      if ($.model.questions.length === 1 && open.length === 1) {
        const question = open[0]
        if (question === undefined) return $
        const draft = draftOf($.model, question.id)
        if (!QuestionAnswer.ready(draft)) return $
        forgetDraft(question.id)
        return $.evolve({ busy: true, error: null }).run(AnswerQuestion.make({ id: question.id, draft }))
      }
      if (!open.every(question => resolvedOf($.model, question))) return $
      // Drafts are cleared once the reloaded rows settle: a failed submit keeps the half-typed answers for a retry.
      const entries = open.map(question => ({
        id: question.id,
        draft: draftOf($.model, question.id),
        skip: $.model.skipped[question.id] === true,
      }))
      return $.evolve({ busy: true, error: null }).run(AnswerQuestions.make({ entries }))
    },
    Skipped: $ => {
      if ($.model.busy) return $
      const open = formOf($.model)
      if (open.length === 0) return $
      if ($.model.questions.length === 1 && open.length === 1) {
        const question = open[0]
        if (question === undefined) return $
        forgetDraft(question.id)
        return $.evolve({ busy: true, error: null }).run(AnswerQuestion.make({ id: question.id, draft: EMPTY_DRAFT }))
      }
      return $.evolve({ busy: true, error: null }).run(
        AnswerQuestions.make({ entries: open.map(question => ({ id: question.id, draft: EMPTY_DRAFT, skip: true })) }),
      )
    },
    UseReply: ($, { id, messageId }) => {
      if ($.model.busy) return $
      const question = findQuestion($.model, id)
      if (question === undefined) return $
      forgetDraft(id)
      // The draft is what the confirmed reply answers: the guess every view shows until the answer comes back.
      const draft = { selected: question.proposal?.selected ?? [], custom: question.proposal?.custom ?? '' }
      return $.evolve({ busy: true, error: null }).run(AnswerQuestion.make({ id, draft, fromMessageId: messageId }))
    },
    Folded: $ => $.evolve({ folded: !$.model.folded }),
  },
  view: (h, model) => {
    const alert = model.error === null ? [] : [h.p.attr('role', 'alert').class(styles.alert).children(model.error)]
    const questions = model.questions
    const cardClass = model.dock ? classes(stackCard, styles.dock) : styles.card
    // An open form in the dock asks for the room the stack gives a row waiting on a person.
    const dockRoom = model.dock && !model.folded ? '' : undefined
    if (model.dock && formOf(model).length === 0) return h.span.attr('data-question-dock', '').attr('hidden', '')
    // A call still streaming its input, or one that asked nothing, has no question: a card only draws a real one.
    if (questions.length === 0)
      return model.error === null
        ? h.span.attr('data-question', 'pending').attr('hidden', '')
        : h.section
            .attr('data-question', 'error')
            .class(cardClass)
            .children(...alert)
    const open = formOf(model)
    const settled = questions.filter(question => question.status !== 'open')
    const prompt = (question: Question) =>
      h.div
        .attr('data-question-prompt', question.id)
        .class(styles.prompt)
        .children(...QuestionAnswer.rich(h, { text: question.question, label: 'Preview' }))
    /** Where a question came from when a subagent asked it in another thread: the eyebrow names that thread. */
    const origin = (question: Question) =>
      question.relayThreadId === undefined || question.threadId === model.thread
        ? []
        : [
            h.span
              .class(styles.origin)
              .attr('data-question-origin', question.threadId ?? '')
              .children(`Subagent · ${question.threadTitle ?? question.threadId ?? ''}`),
          ]
    /** The row above the prompt: where it came from and its header, then the form's `n / total` when it pages. */
    const fold = () =>
      h.button
        .attr('type', 'button')
        .class(styles.fold)
        .attr('data-question-fold', model.folded ? 'folded' : 'open')
        .attr('aria-expanded', model.folded ? 'false' : 'true')
        .attr('aria-label', model.folded ? 'Show the question' : 'Fold the question')
        .on('click', () => QuestionCardMessage.Folded())
        .children(h.span.class(model.folded ? stackIcons.chevron : stackIcons.chevronUp).attr('aria-hidden', 'true'))
    const head = (question: Question, progress: string | null) => {
      const eyebrow = [
        ...origin(question),
        ...(question.header === undefined ? [] : [h.span.class(styles.header).attr('data-question-header', '').children(question.header)]),
        ...(model.dock && model.folded
          ? [
              h.span
                .class(styles.foldedLine)
                .attr('data-question-line', question.id)
                .children(...InlineMarkdown(h, QuestionLine.of(question.question))),
            ]
          : []),
      ]
      if (eyebrow.length === 0 && progress === null && !model.dock) return []
      return [
        h.div
          .class(styles.head)
          .children(
            h.span.class(classes(styles.eyebrow, model.dock && model.folded && styles.foldedEyebrow)).children(...eyebrow),
            h.span
              .class(styles.trail)
              .children(
                ...(progress === null ? [] : [h.span.class(styles.progress).attr('data-question-progress', '').children(progress)]),
                ...(model.dock ? [fold()] : []),
              ),
          ),
      ]
    }
    const settledLine = (question: Question) =>
      h.p
        .key(`settled:${question.id}`)
        .attr('data-question-settled', question.id)
        .class(styles.settled)
        .children(`${labelOf(question)} — ${settledText(question) ?? ''}`)
    const waitingLine = (question: Question) =>
      h.p
        .key(`waiting:${question.id}`)
        .attr('data-question-waiting', question.id)
        .class(styles.settled)
        .children(`${labelOf(question)} — ${waitingText(question)}`)
    const settledView = (list: ReadonlyArray<Question>) =>
      list.length === 0
        ? []
        : [
            h.div
              .key('settled')
              .attr('data-answer', '')
              .class(styles.settledList)
              .children(...list.map(settledLine)),
          ]
    if (open.length === 0) {
      const waiting = questions.filter(question => question.status === 'open')
      if (waiting.length > 0)
        return h.section
          .attr('data-question', 'waiting')
          .attr('aria-label', questions.length === 1 ? 'Question from the agent' : 'Questions from the agent')
          .class(cardClass)
          .children(...settledView(settled), h.div.class(styles.settledList).children(...waiting.map(waitingLine)), ...alert)
      const status = questions.every(question => question.status === questions[0]?.status) ? (questions[0]?.status ?? 'withdrawn') : 'settled'
      const only = questions.length === 1 ? questions[0] : undefined
      if (only !== undefined) {
        return h.section
          .attr('data-question', status)
          .attr('aria-label', 'Question from the agent')
          .class(cardClass)
          .children(
            ...head(only, null),
            prompt(only),
            ...(only.preview == null ? [] : [QuestionAnswer.preview(h, { html: only.preview, label: 'Preview', choice: false })]),
            h.p
              .attr('data-answer', '')
              .class(styles.settled)
              .children(settledText(only) ?? ''),
            ...alert,
          )
      }
      return h.section
        .attr('data-question', status)
        .attr('aria-label', 'Questions from the agent')
        .class(cardClass)
        .children(...settledView(questions), ...alert)
    }
    if (model.dock && model.folded) {
      const active = open[Math.min(model.index, open.length - 1)] ?? open[0]
      if (active !== undefined)
        return h.section
          .attr('data-question', 'open')
          .attr('data-question-dock', 'folded')
          .attr('aria-label', open.length === 1 ? 'Question from the agent' : 'Questions from the agent')
          .class(cardClass)
          .children(...head(active, open.length === 1 ? null : `${Math.min(model.index, open.length - 1) + 1} / ${open.length}`))
    }
    const optionsOf = (question: Question) =>
      question.options.map(option => ({
        label: option.label,
        description: option.description ?? null,
        recommended: option.recommended === true,
        preview: option.preview ?? null,
      }))
    const question = questions.length === 1 && open.length === 1 ? open[0] : undefined
    if (question !== undefined) {
      const draft = draftOf(model, question.id)
      return h.section
        .attr('data-question', 'open')
        .attr('data-dock-approval', dockRoom)
        .attr('aria-label', 'Question from the agent')
        .class(cardClass)
        .children(
          ...head(question, null),
          prompt(question),
          ...(question.preview === null ? [] : [QuestionAnswer.preview(h, { html: question.preview, label: 'Preview', choice: false })]),
          QuestionAnswer.form(h, {
            id: question.id,
            threadId: question.threadId ?? model.thread,
            options: optionsOf(question),
            multiSelect: question.multiSelect,
            allowCustom: question.allowCustom,
            draft,
            proposal: question.proposal === undefined ? null : { messageId: question.proposal.messageId, text: QuestionAnswer.wordsOf(question.proposal) },
            busy: model.busy,
            onChoice: label => QuestionCardMessage.Toggled({ id: question.id, label }),
            onTyped: text => QuestionCardMessage.Typed({ id: question.id, text }),
            onUseReply: messageId => QuestionCardMessage.UseReply({ id: question.id, messageId }),
            answer: QuestionCardMessage.Submitted(),
            skip: QuestionCardMessage.Skipped(),
          }),
          ...alert,
        )
    }
    const position = Math.min(model.index, open.length - 1)
    // SAFETY: open is non-empty past the `open.length === 0` branch above, and position is clamped into it.
    const active = open[position] as Question
    const draft = draftOf(model, active.id)
    const isLast = position === open.length - 1
    const skipped = model.skipped[active.id] === true
    const canAdvance = resolvedOf(model, active)
    const allResolved = open.every(question => resolvedOf(model, question))
    return h.section
      .attr('data-question', 'open')
      .attr('data-dock-approval', dockRoom)
      .attr('data-question-batch', String(open.length))
      .attr('aria-label', 'Questions from the agent')
      .class(cardClass)
      .children(
        ...settledView(settled),
        ...head(active, `${position + 1} / ${open.length}`),
        prompt(active),
        ...(active.preview === null ? [] : [QuestionAnswer.preview(h, { html: active.preview, label: 'Preview', choice: false })]),
        ...(skipped ? [h.p.class(styles.skipped).attr('data-question-skipped', active.id).children('Skipped')] : []),
        QuestionAnswer.fields(h, {
          id: active.id,
          threadId: active.threadId ?? model.thread,
          options: optionsOf(active),
          multiSelect: active.multiSelect,
          allowCustom: active.allowCustom,
          draft,
          proposal: null,
          busy: model.busy,
          onChoice: label => QuestionCardMessage.Toggled({ id: active.id, label }),
          onTyped: text => QuestionCardMessage.Typed({ id: active.id, text }),
          onUseReply: messageId => QuestionCardMessage.UseReply({ id: active.id, messageId }),
        }),
        h.div.class(styles.footer).children(
          h.div.class(styles.pager).children(
            h.button
              .attr('type', 'button')
              .class(styles.action)
              .attr('data-question-prev', active.id)
              .attr('aria-label', 'Previous question')
              .attr('disabled', model.busy || position === 0 ? '' : undefined)
              .on('click', () => QuestionCardMessage.Stepped({ index: position - 1 }))
              .children('Back'),
            h.button
              .attr('type', 'button')
              .class(styles.action)
              .attr('data-question-skip', active.id)
              .attr('disabled', model.busy ? '' : undefined)
              .on('click', () => QuestionCardMessage.SkippedQuestion({ id: active.id }))
              .children('Skip'),
          ),
          isLast
            ? h.button
                .attr('type', 'button')
                .class(styles.primary)
                .attr('data-question-submit', active.id)
                .attr('disabled', model.busy || !allResolved ? '' : undefined)
                .on('click', () => QuestionCardMessage.Submitted())
                .children(model.busy ? 'Sending…' : 'Submit')
            : h.button
                .attr('type', 'button')
                .class(styles.primary)
                .attr('data-question-next', active.id)
                .attr('disabled', model.busy || !canAdvance ? '' : undefined)
                .on('click', () => QuestionCardMessage.Stepped({ index: position + 1 }))
                .children('Next'),
        ),
        ...alert,
      )
  },
})

/** Each card reads its own slot's params (`local`): a shared layer would read the first card's questions for all. */
export const QuestionCard = QuestionCardNoDeps.pipe(Component.provide([ReadQuestion.layer, AnswerQuestion.layer, AnswerQuestions.layer], { local: true }))

export default { component: QuestionCard, events: IslandEvents } satisfies IslandModule
