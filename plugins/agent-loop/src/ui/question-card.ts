import { answerPictures, Draft, FileEvent, UploadAnswer, filesView, fileDrop, fileInput, DraftFiles } from '@notrecode/threads/web/answer-files'
import { Command, Component, Mount, Subscription, UiSchema } from '@effect/ui'
import { Html } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { askCard, askChoice, AskNumbers } from '@notrecode/web-plugin/ask-card'
import { KernelClient } from '@notrecode/web-plugin/client'
import { type AskedQuestion, composerAnswers } from '@notrecode/web-plugin/composer-answers'
import { classes } from '@notrecode/web-plugin/design'
import { describeError } from '@notrecode/web-plugin/errors'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { InlineMarkdown } from '@notrecode/web-plugin/markdown'
import { stackCard, stackIcons } from '@notrecode/web-plugin/stack-card'
import { Context, Effect, Option, Predicate, Result, Schema, Stream } from 'effect'
import { QuestionLine } from '../question-board.ts'
import { Question, QuestionRefused, questionsAnswer, questionsAnswerMany, questionsBatch, questionsPending } from '../question-contracts.ts'
import { QuestionAnswer, stickyActions } from './question-answer.ts'
import { AnswerOverlay, type PressedAnswer } from './answer-overlay.ts'
import { QuestionCall } from './question-call.ts'
import { questionChanges } from './question-changes.ts'
import { QuestionCallRow } from './question-row.ts'

/**
 * The questions of a call that asks the user. In the messages it is the call's own row (`timeline.card:questions.ask`,
 * params `{ threadId, callId, input, output, isError }`): what was asked and where it stands, whole once opened
 * (`question-row.ts`).
 *
 * A question of a thread is answered in one place, off the messages, and its row there follows it: the same island
 * docks on the composer (`thread.composer.dock`, params `{ threadId }` with no call) and holds every question something is
 * parked on, the thread's own and those its subagents passed up, oldest first as one form; `question-status.ts` puts it
 * among the bands of Status for the questions nobody waits for (plans/work/web-thread-ux.md RM-1, RM-4). A card outside a
 * thread has no composer above it and answers in place, with the form the Questions panel draws (`QuestionAnswer.form`). Each card follows `questions.watch`, so a later ask or an answer
 * given elsewhere redraws it.
 */

const EMPTY_DRAFT: Draft = { selected: [], custom: '' }

/** The browser key a half-typed answer is kept under, so a page refresh on the same question restores it. */
const draftKey = (questionId: string) => `notrecode.question-card.draft.${questionId}`
const decodeDraft = Schema.decodeUnknownOption(Schema.fromJsonString(Draft))
const savedDraft = (questionId: string): Draft | undefined => {
  const raw = globalThis.localStorage?.getItem(draftKey(questionId))
  return raw == null ? undefined : Option.getOrUndefined(decodeDraft(raw))
}
const saveDraft = (questionId: string, draft: Draft) => {
  globalThis.localStorage?.setItem(draftKey(questionId), JSON.stringify({ selected: draft.selected, custom: draft.custom }))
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

/** Where a card draws: under its `questions.ask` row, on the composer, or among the bands Status shows. */
const Place = Schema.Literals(['timeline', 'composer', 'status'])

/** Which questions a card with no call holds; `question-status.ts` provides the other one. */
export const QuestionPlace = Context.Reference<'composer' | 'status'>('notrecode/agent-loop/QuestionPlace', { defaultValue: () => 'composer' })

/** The questions this card shows: its call's, or what its place above the composer holds; with the thread's id. */
const formFields = {
  questions: Schema.Array(Question),
  thread: Schema.optionalKey(Schema.String),
  place: Schema.optionalKey(Place),
  panel: Schema.optionalKey(Schema.String),
}

export const QuestionCardMessage = UiSchema.TaggedEnum({
  /** The questions as a read found them, at the start and after each change. */
  Read: formFields,
  /** They could not be read: what the card showed stays, and the next change reads again. `missing`: none is stored. */
  ReadFailed: { error: Schema.String, missing: Schema.Boolean },
  /** The call as the messages hold it, before anything is read. */
  Called: { call: QuestionCall.Data },
  /** The row in the messages, opened or closed. */
  ToggledRow: {},
  /** The questions as an answer given here left them. */
  Loaded: formFields,
  Reloaded: { ...formFields, error: Schema.NullOr(Schema.String) },
  /** The call's questions as every view draws them now: the last read with each pressed answer on top. */
  WatchedBatch: { questions: Schema.Array(Question) },
  /** What waits on the person in the thread, as every view draws it now: a card above the composer takes its own. */
  WatchedPending: { pending: Schema.Array(Question) },
  /** An answer given here was refused. */
  Failed: { error: Schema.String },
  Toggled: { id: Schema.String, label: Schema.String },
  Files: FileEvent,
  Typed: { id: Schema.String, text: Schema.String },
  /** One press on the only question the composer holds: a single choice answers it, several toggle. */
  Chose: { id: Schema.String, label: Schema.String },
  /** The composer under the question: whether its field holds words, and the words it just sent as the answer. */
  Composed: { id: Schema.String, typing: Schema.Boolean, custom: Schema.NullOr(Schema.String) },
  SkippedQuestion: { id: Schema.String },
  Submitted: {},
  Skipped: {},
  UseReply: { id: Schema.String, messageId: Schema.String },
  Folded: {},
  /** "Look" on a visual review: the Questions panel opens on it, the one place it is looked at and answered. */
  Looked: { id: Schema.String },
})

/** An open question the person answers now: not one the parent agent still holds. */
const waitsOnPerson = (question: Question) => question.status === 'open' && question.heldBy === undefined

/**
 * Where a question waiting on the person is answered: on the composer while a run or a subagent is parked on it, in Status
 * when its agent works on without the answer (`wait: false`). Null: the run's own card holds it (one question of a CLI
 * turn; a batch needs the form), or it does not wait on them.
 */
export const answerPlace = (question: Question): 'composer' | 'status' | null => {
  if (!waitsOnPerson(question)) return null
  if (question.detached === true) return 'status'
  return question.onRunCard === true && (question.batch?.total ?? 1) === 1 ? null : 'composer'
}

/** The questions a card shows, read again: its call's, or what its place above the composer holds. */
const readForm = Effect.fn('question form read')(function* (
  client: KernelClient['Service'],
  params: Readonly<Record<string, string>>,
  place: 'composer' | 'status',
) {
  const thread = params['threadId'] ?? ''
  if (params['callId'] === undefined) {
    // A new thread's draft has no thread yet.
    const waiting = thread === '' ? [] : yield* AnswerOverlay.drawnRead(client, questionsPending, { threadId: thread })

    return { questions: waiting.filter(question => answerPlace(question) === place), thread, place, panel: params['panel'] ?? '' }
  }
  const questions = yield* AnswerOverlay.drawnRead(client, questionsBatch, { threadId: thread, callId: params['callId'] ?? '' })

  return { questions, thread }
})

/** A card's pressed answer: the card's own thread and call are where every view of it reads the question. */
const pressedOf = (options: { readonly params: Readonly<Record<string, string>>; readonly id: string; readonly draft: Draft }): PressedAnswer => ({
  id: options.id,
  threadId: (options.params['threadId'] ?? '') === '' ? null : (options.params['threadId'] ?? null),
  callId: options.params['callId'] ?? null,
  selected: options.draft.selected,
  custom: options.draft.custom.trim(),
  ...(options.draft.attachments ? { attachments: options.draft.attachments } : {}),
})

/**
 * The card's questions, read again as they change. A place above the composer says nothing of a read that failed: what it
 * held stays, and the next change reads again.
 */
const readCard = () =>
  Stream.unwrap(
    Effect.gen(function* () {
      const params = yield* IslandParams
      const client = yield* KernelClient
      const place = yield* QuestionPlace
      const thread = params['threadId'] ?? ''

      const follow = LiveRead.follow({
        changes: thread === '' ? Stream.empty : questionChanges(thread),
        read: readForm(client, params, place).pipe(Effect.map(form => QuestionCardMessage.Read(form))),
        ...(params['callId'] === undefined
          ? {}
          : { failed: error => QuestionCardMessage.ReadFailed({ error: describeError(error), missing: Predicate.isTagged(error, 'QuestionNotFound') }) }),
      })

      return params['callId'] === undefined ? follow : Stream.concat(Stream.make(QuestionCardMessage.Called({ call: QuestionCall.of(params) })), follow)
    }),
  )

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
 * `questions.answerMany` for one form holding every open question, from one ask or several: each is answered or skipped,
 * oldest asked first, in one call, so the agent gets the answers together. A refused one alone waits again.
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
      const place = yield* QuestionPlace

      return input =>
        Effect.gen(function* () {
          const skipping = (entry: (typeof input.entries)[number]) => entry.skip || !QuestionAnswer.ready(entry.draft)
          const entries = input.entries.map(entry => ({ id: entry.id, draft: skipping(entry) ? EMPTY_DRAFT : entry.draft, skip: skipping(entry) }))
          const outcomes = yield* AnswerOverlay.answerTogether({
            client,
            answers: entries.map(entry => pressedOf({ params, id: entry.id, draft: entry.draft })),
            write: client
              .invoke(questionsAnswerMany, {
                answers: entries.map(entry => (entry.skip ? { id: entry.id } : QuestionAnswer.inputOf({ id: entry.id, draft: entry.draft }))),
              })
              .pipe(
                Effect.map(({ results }) =>
                  results.map(({ id, question, refused }) =>
                    question === null
                      ? Result.fail(new QuestionRefused(refused ?? { message: `question ${id} was not answered`, hint: 'Send it again.' }))
                      : Result.succeed(question),
                  ),
                ),
              ),
          })
          const answered = outcomes.flatMap(outcome => (Result.isSuccess(outcome) ? [outcome.success] : []))
          const failure = outcomes.find(outcome => Result.isFailure(outcome))
          // A partial submit (one entry already answered elsewhere) still reloads the whole form, so it settles on what the
          // store holds instead of leaving the person with stale open rows.
          const reloaded = yield* readForm(client, params, place).pipe(Effect.orElseSucceed(() => ({ questions: answered, thread: params['threadId'] ?? '' })))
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
    // The card's top edge stays while a tall form scrolls under it, as the answers do at its foot: it lies on the card's own
    // border until that one scrolls away. Not the question itself: a long one would leave no room for its choices.
    '&[data-dock-approval]::before': {
      content: '""',
      flex: 'none',
      position: 'sticky',
      top: '0px',
      zIndex: 1,
      height: '1px',
      backgroundColor: 'border',
      $raw: { marginTop: '-9px', marginInline: '-13px' },
    },
    // A preview reads at a glance here and leaves the choices on screen; the timeline card draws it at full height.
    '& iframe': { height: '160px' },
  }),
  trail: css.class({ display: 'flex', flex: 'none', alignItems: 'center', gap: 1 }),
  head: css.class({ display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: 1, minWidth: 0 }),
  /** A question with no header: its own words share the fold's line, the first of them level with the arrow. */
  leadHead: css.class({ alignItems: 'flex-start' }),
  lead: css.class({ flex: 1, minWidth: 0, paddingTop: 0.5, phone: { paddingTop: 1.5 } }),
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
  /** One question of an inline batch: its head, prompt and fields, then its own Skip toggle. */
  batchItem: css.class({ display: 'flex', flexDirection: 'column', gap: 1 }),
  skipped: css.class({ margin: 0, color: 'fg-muted', fontSize: 'xs' }),
  /** One line per visual review: what it shows, then the button that opens it. */
  review: css.class({ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 1, minWidth: 0 }),
  reviewLine: css.class({ flex: 1, minWidth: 0, fontSize: 'sm', overflowWrap: 'anywhere' }),
  footer: css.class({ display: 'flex', alignItems: 'center', gap: 1, minHeight: '32px', phone: { minHeight: '44px' } }),
  /** The whole form's Submit stays in sight while its questions scroll under it on the composer. */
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

const labelOf = (question: Question) => (question.header === undefined || question.header === '' ? question.question : question.header)

const mergedQuestions = (existing: ReadonlyArray<Question>, incoming: ReadonlyArray<Question>): ReadonlyArray<Question> => {
  if (existing.length === 0) return incoming
  const byId = new Map(incoming.map(question => [question.id, question]))
  const known = new Set(existing.map(question => question.id))
  return [...existing.map(question => byId.get(question.id) ?? question), ...incoming.filter(question => !known.has(question.id))]
}

const draftOf = (model: { readonly drafts: Readonly<Record<string, Draft>> }, id: string): Draft => model.drafts[id] ?? EMPTY_DRAFT

/** A visual review nobody answered: a card only points at it, since its pictures need the room of the Questions panel. */
const openReview = (question: Question) => question.review !== undefined && question.status === 'open'

/** The questions this card's form answers, oldest ask first. The timeline card of a thread answers none (`answerPlace`). */
const formOf = (model: { readonly questions: ReadonlyArray<Question>; readonly thread: string; readonly place: typeof Place.Type }) =>
  model.place === 'timeline' && model.thread !== '' ? [] : model.questions.filter(question => answerPlace(question) !== null && !openReview(question))

/** One question to draw or answer on its own, beside any visual review the card points at. */
const alone = (model: { readonly questions: ReadonlyArray<Question> }) => model.questions.filter(question => !openReview(question)).length === 1

const findQuestion = (model: { readonly questions: ReadonlyArray<Question> }, id: string) => model.questions.find(each => each.id === id)

const resolvedOf = (model: { readonly drafts: Readonly<Record<string, Draft>>; readonly skipped: Readonly<Record<string, boolean>> }, question: Question) =>
  model.skipped[question.id] === true || QuestionAnswer.ready(draftOf(model, question.id), question.allowCustom)

const QuestionCardModel = Schema.Struct({
  questions: Schema.Array(Question),
  thread: Schema.String,
  drafts: Schema.Record(Schema.String, Draft),
  skipped: Schema.Record(Schema.String, Schema.Boolean),
  busy: Schema.Boolean,
  /** Why the last answer was refused: it stays while a question it was given with still waits. */
  error: Schema.NullOr(Schema.String),
  /** Whether the questions were read once. */
  loaded: Schema.Boolean,
  /** Why they could not be read, until they are. */
  readError: Schema.NullOr(Schema.String),
  /** The server holds no question of this call: only the call itself tells of one. */
  missing: Schema.Boolean,
  call: Schema.NullOr(QuestionCall.Data),
  /** The row in the messages shows the questions whole. */
  opened: Schema.Boolean,
  /** Above the composer (no call) it holds only what waits, and folds to one line. */
  place: Place,
  folded: Schema.Boolean,
  /** The tab whose composer takes this card's typed answers; `''` where none does, and the card has its own field. */
  panel: Schema.String,
  /** That composer's field holds words: a send answers with them, so the choices step back. */
  typing: Schema.Boolean,
})

/**
 * The model after a read: the call's questions merged over what the card had, and a draft
 * (kept in the browser) for each question the form may answer; a settled question drops its draft.
 */
const settledForm = (
  model: typeof QuestionCardModel.Type,
  loaded: {
    readonly questions: ReadonlyArray<Question>
    readonly thread?: string
    readonly place?: typeof Place.Type
    readonly panel?: string
    /** A guess (`watched`) settled them, not a read: a refused answer takes it back, so the drafts stay for a retry. */
    readonly guessed?: boolean
  },
) => {
  const place = loaded.place ?? model.place
  // A place above the composer drops an answered question: what it holds is only what still waits.
  const questions = place === 'timeline' ? mergedQuestions(model.questions, loaded.questions) : loaded.questions
  const drafts: Record<string, Draft> = {}
  const skipped: Record<string, boolean> = {}
  for (const question of questions) {
    if (question.status !== 'open') {
      if (loaded.guessed !== true) forgetDraft(question.id)
      if (loaded.guessed === true && model.drafts[question.id] !== undefined) drafts[question.id] = model.drafts[question.id] ?? EMPTY_DRAFT
      continue
    }
    drafts[question.id] = model.drafts[question.id] ?? savedDraft(question.id) ?? EMPTY_DRAFT
    skipped[question.id] = model.skipped[question.id] ?? savedSkip(question.id)
  }
  const thread = loaded.thread ?? model.thread
  return { questions, thread, place, drafts, skipped, panel: loaded.panel ?? model.panel }
}

/** The card's questions as every view of them draws them: a pressed answer shows here at once. */
const watchForm = ([thread, place]: readonly [string, typeof Place.Type]) =>
  Stream.unwrap(
    Effect.gen(function* (): Effect.fn.Return<Stream.Stream<typeof QuestionCardMessage.Type>, never, KernelClient | IslandParams> {
      const client = yield* KernelClient
      const callId = (yield* IslandParams)['callId']
      if (place !== 'timeline' || callId === undefined)
        return AnswerOverlay.watched(client, questionsPending, { threadId: thread }).pipe(
          Stream.map(pending => QuestionCardMessage.WatchedPending({ pending })),
        )

      return AnswerOverlay.watched(client, questionsBatch, { threadId: thread, callId }).pipe(
        Stream.map(questions => QuestionCardMessage.WatchedBatch({ questions })),
      )
    }),
  )

/** The one question docked over a composer that takes its typed answer: it draws as the shared ask card, with no field. */
const askedOf = (model: typeof QuestionCardModel.Type): Question | undefined => {
  if (model.place !== 'composer' || model.panel === '') return undefined
  const open = formOf(model)
  return open.length === 1 ? open[0] : undefined
}

/** A subagent's question, passed up from its own thread. */
const relayed = (question: Question, thread: string) => question.relayThreadId !== undefined && question.threadId !== thread

/** Tells the composer what waits right above it, for as long as it does. */
const publishAsked = ([panel, id, as, options, allowCustom, held]: readonly [string, string, string, number, boolean, string]) => {
  const channel = composerAnswers.of(panel)
  const asked: AskedQuestion = { id, as, options, allowCustom, held }
  return Stream.unwrap(
    Effect.acquireRelease(
      Effect.sync(() => channel.publish({ ...channel.current(), asked })),
      () =>
        Effect.sync(() => {
          // The next question may have taken the place already.
          if (channel.current().asked === asked) channel.publish({ ...channel.current(), asked: null })
        }),
    ).pipe(Effect.as(Stream.never)),
  )
}

/** The files a person added to the message box while it answers this question: each handful once. */
const handed = ([panel, id, threadId]: readonly [string, string, string]) =>
  Stream.suspend(() => {
    const channel = composerAnswers.of(panel)
    let taken = channel.current().handed
    return channel.changes.pipe(
      Stream.filter(answer => {
        const fresh = answer.handed !== taken && answer.question === id
        taken = answer.handed
        return fresh
      }),
      Stream.map(({ files }) => QuestionCardMessage.Files({ id, threadId, action: { _tag: 'Add', files } })),
    )
  })

/** The composer's words for the question it answers: each send once, never one made before this card listened. */
const composed = ([panel, id]: readonly [string, string]) =>
  Stream.suspend(() => {
    const channel = composerAnswers.of(panel)
    let sent = channel.current().sent
    return channel.changes.pipe(
      Stream.map(answer => {
        const custom = answer.sent !== sent && answer.question === id ? answer.custom : null
        sent = answer.sent
        return QuestionCardMessage.Composed({ id, typing: answer.typing && answer.question === id, custom })
      }),
    )
  })

const Def = Html.component({ name: 'QuestionCard', model: QuestionCardModel, message: QuestionCardMessage, events: IslandEvents })

export const QuestionCardNoDeps = Def.make({
  init: $ =>
    $.set({
      questions: [],
      thread: '',
      drafts: {},
      skipped: {},
      busy: false,
      error: null,
      loaded: false,
      readError: null,
      missing: false,
      call: null,
      opened: false,
      place: 'timeline',
      folded: false,
      panel: '',
      typing: false,
    }),
  subscriptions: $ => {
    const asked = askedOf($.model)
    const several = $.model.place === 'composer' && formOf($.model).length > 1 ? formOf($.model)[0] : undefined
    const waits = asked ?? several
    return [
      waits !== undefined &&
        $.model.panel !== '' &&
        Subscription.make(
          'asked',
          [
            $.model.panel,
            waits.id,
            relayed(waits, $.model.thread) ? 'the subagent' : 'the agent',
            waits.options.length,
            // A form of several has its own fields; an answer on its way takes no second one.
            asked !== undefined && asked.allowCustom && !$.model.busy,
            asked === undefined ? '' : DraftFiles.heldBy(draftOf($.model, asked.id)),
          ] as const,
          publishAsked,
        ),
      asked !== undefined && Subscription.make('composed', [$.model.panel, asked.id] as const, composed),
      asked !== undefined && Subscription.make('handed', [$.model.panel, asked.id, asked.threadId ?? $.model.thread] as const, handed),
      // An answer on its way settles the form itself: a read must not redraw it under the person's press. Once it is back,
      // the questions are read again, with what changed meanwhile. A call whose questions are all settled reads no more.
      !$.model.busy &&
        (!$.model.loaded || $.model.place !== 'timeline' || $.model.questions.some(question => question.status === 'open')) &&
        Subscription.make('questions', [] as const, readCard),
      $.model.thread !== '' && Subscription.make('form', [$.model.thread, $.model.place] as const, watchForm),
    ]
  },
  update: {
    Read: ($, read) => {
      const next = { ...$.model, ...settledForm($.model, read) }
      const before = new Set(formOf($.model).map(question => question.id))
      return $.evolve({
        ...next,
        loaded: true,
        readError: null,
        missing: false,
        error: formOf(next).some(question => before.has(question.id)) ? $.model.error : null,
      })
    },
    ReadFailed: ($, { error, missing }) => $.evolve(missing ? { readError: null, missing } : { readError: error }),
    Called: ($, { call }) => $.evolve({ call }),
    ToggledRow: $ => $.evolve({ opened: !$.model.opened }),
    Loaded: ($, loaded) => $.evolve({ ...settledForm($.model, loaded), busy: false, error: null }),
    Reloaded: ($, loaded) => $.evolve({ ...settledForm($.model, loaded), busy: false, error: loaded.error }),
    WatchedBatch: ($, { questions }) => ($.model.place === 'timeline' ? $.evolve(settledForm($.model, { questions, guessed: true })) : $),
    WatchedPending: ($, { pending }) =>
      $.model.place === 'timeline'
        ? $
        : $.evolve(settledForm($.model, { questions: pending.filter(question => answerPlace(question) === $.model.place), guessed: true })),
    Failed: ($, { error }) => $.evolve({ busy: false, error }),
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
    Files: ($, event) => {
      const { id } = event
      const { draft, command } = DraftFiles.change(draftOf($.model, id), event, QuestionCardMessage.Files)
      const changed = $.evolve({ drafts: { ...$.model.drafts, [id]: draft } })
      return command === undefined ? changed : changed.run(command)
    },
    Typed: ($, { id, text }) => {
      const draft = { ...draftOf($.model, id), custom: text }
      saveDraft(id, draft)
      saveSkip(id, false)
      return $.evolve({ drafts: { ...$.model.drafts, [id]: draft }, skipped: { ...$.model.skipped, [id]: false } })
    },
    // The only choice is the answer; one of several toggles.
    Chose: ($, { id, label }) => {
      const asked = askedOf($.model)
      if (asked?.id !== id || $.model.busy || !asked.options.some(option => option.label === label)) return $
      const kept = draftOf($.model, id)
      if (DraftFiles.heldBy(kept) !== '') return $
      const draft = asked.multiSelect
        ? { ...kept, selected: QuestionAnswer.toggled({ selected: kept.selected, multiSelect: true, label }) }
        : { ...kept, selected: [label], custom: '' }
      const drafts = { ...$.model.drafts, [id]: draft }
      if (asked.multiSelect) {
        saveDraft(id, draft)
        return $.evolve({ drafts })
      }
      forgetDraft(id)
      return $.evolve({ busy: true, error: null, drafts }).run(AnswerQuestion.make({ id, draft }))
    },
    Composed: ($, { id, typing, custom }) => {
      const asked = askedOf($.model)
      if (custom === null || $.model.busy || asked?.id !== id) return typing === $.model.typing ? $ : $.evolve({ typing })
      // Kept until the answer is stored: a refused one offers the same words again.
      const kept = draftOf($.model, id)
      if (DraftFiles.heldBy(kept) !== '') return $
      const draft = { ...kept, selected: asked.multiSelect ? draftOf($.model, id).selected : [], custom }
      saveDraft(id, draft)
      return $.evolve({ typing, busy: true, error: null, drafts: { ...$.model.drafts, [id]: draft } }).run(AnswerQuestion.make({ id, draft }))
    },
    SkippedQuestion: ($, { id }) => {
      if ($.model.busy) return $
      const open = formOf($.model)
      if (!open.some(question => question.id === id)) return $
      const next = $.model.skipped[id] !== true
      saveSkip(id, next)
      return $.evolve({ skipped: { ...$.model.skipped, [id]: next } })
    },
    Submitted: $ => {
      if ($.model.busy) return $
      const open = formOf($.model)
      if (open.length === 0) return $
      if (alone($.model) && open.length === 1) {
        const question = open[0]
        if (question === undefined) return $
        const draft = draftOf($.model, question.id)
        if (!QuestionAnswer.ready(draft, question.allowCustom)) return $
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
      if (alone($.model) && open.length === 1) {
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
    Looked: ($, { id }) => {
      const thread = findQuestion($.model, id)?.threadId ?? $.model.thread
      return $.emit(
        IslandEvents.OpenPanel({ kind: 'questions.questions', params: { ...(thread === '' ? {} : { thread }), item: `q:${id}`, review: `q:${id}` } }),
      )
    },
  },
  view: (h, model) => {
    const error = model.error ?? model.readError
    const alert = error === null ? [] : [h.p.attr('role', 'alert').class(styles.alert).children(error)]
    const questions = model.questions.filter(question => !openReview(question))
    const looks = model.questions.filter(openReview).map(question =>
      h.div
        .key(`review:${question.id}`)
        .attr('data-question-review', question.id)
        .class(styles.review)
        .children(
          h.span
            .class(styles.reviewLine)
            .children(h.span.class(styles.header).children('Visual review'), ' ', ...InlineMarkdown(h, QuestionLine.of(question.question))),
          h.button
            .attr('type', 'button')
            .class(styles.action)
            .attr('data-question-look', question.id)
            .on('click', () => QuestionCardMessage.Looked({ id: question.id }))
            .children('Look'),
        ),
    )
    const docked = model.place !== 'timeline'
    const cardClass = docked ? classes(stackCard, styles.dock) : styles.card
    // An open form on the composer gets the room of a row waiting on a person, and stays while the bands are folded.
    const dockRoom = model.place === 'composer' && !model.folded ? '' : undefined
    if (formOf(model).length === 0 && looks.length > 0)
      return h.section
        .attr('data-question', 'waiting')
        .attr('aria-label', looks.length === 1 ? 'Visual review' : 'Visual reviews')
        .class(cardClass)
        .children(...looks, ...alert)
    if (docked && formOf(model).length === 0) return h.span.attr('data-question-dock', '').attr('hidden', '')
    const open = formOf(model)
    // In the messages the questions are told, never answered: their one form is above the composer.
    const row = open.length === 0 ? QuestionCallRow.view(h, { model, toggled: QuestionCardMessage.ToggledRow() }) : null
    if (row !== null) return row
    // A call still streaming its input, or one that asked nothing, has no question: a card only draws a real one.
    if (questions.length === 0)
      return error === null
        ? h.span.attr('data-question', 'pending').attr('hidden', '')
        : h.section
            .attr('data-question', 'error')
            .class(cardClass)
            .children(...alert)
    const settled = questions.filter(question => question.status !== 'open')
    const prompt = (question: Question) =>
      h.div
        .attr('data-question-prompt', question.id)
        .class(styles.prompt)
        .children(...QuestionAnswer.rich(h, { text: question.question, label: 'Preview' }))
    /** Where a question came from when a subagent asked it in another thread: the eyebrow names that thread. */
    const origin = (question: Question) =>
      !relayed(question, model.thread)
        ? []
        : [
            h.span
              .class(styles.origin)
              .attr('data-question-origin', question.threadId ?? '')
              .children(`Subagent · ${question.threadTitle ?? question.threadId ?? ''}`),
          ]
    /** The row above the prompt: where it came from and its header, then its place in a form of several ("1 of 3"). */
    const fold = () =>
      h.button
        .attr('type', 'button')
        .class(styles.fold)
        .attr('data-question-fold', model.folded ? 'folded' : 'open')
        .attr('aria-expanded', model.folded ? 'false' : 'true')
        .attr('aria-label', model.folded ? 'Show the question' : 'Fold the question')
        .on('click', () => QuestionCardMessage.Folded())
        .children(h.span.class(model.folded ? stackIcons.chevron : stackIcons.chevronUp).attr('aria-hidden', 'true'))
    /** Nothing to say over the prompt: a row for the fold alone would be an empty line. */
    const untitled = (question: Question) => docked && !model.folded && question.header === undefined && origin(question).length === 0
    const head = (question: Question, progress: string | null) => {
      const place = progress === null ? [] : [h.span.class(styles.progress).attr('data-question-progress', '').children(progress)]
      if (untitled(question))
        return [
          h.div
            .class(classes(styles.head, styles.leadHead))
            .attr('data-question-lead', question.id)
            .children(h.div.class(styles.lead).children(prompt(question)), h.span.class(styles.trail).children(...place, fold())),
        ]
      const eyebrow = [
        ...origin(question),
        ...(question.header === undefined ? [] : [h.span.class(styles.header).attr('data-question-header', '').children(question.header)]),
        ...(docked && model.folded
          ? [
              h.span
                .class(styles.foldedLine)
                .attr('data-question-line', question.id)
                .children(...InlineMarkdown(h, QuestionLine.of(question.question))),
            ]
          : []),
      ]
      if (eyebrow.length === 0 && progress === null && !docked) return []
      return [
        h.div
          .class(styles.head)
          .children(
            h.span.class(classes(styles.eyebrow, docked && model.folded && styles.foldedEyebrow)).children(...eyebrow),
            h.span.class(styles.trail).children(...place, ...(docked ? [fold()] : [])),
          ),
      ]
    }
    const settledLine = (question: Question) =>
      h.p
        .key(`settled:${question.id}`)
        .attr('data-question-settled', question.id)
        .class(styles.settled)
        .children(`${labelOf(question)} — ${QuestionCallRow.standing(question)}`)
    const picturesOf = (question: Question) => answerPictures(h, { files: question.answer?.attachments, threadId: question.threadId ?? model.thread })
    const settledView = (list: ReadonlyArray<Question>) =>
      list.length === 0
        ? []
        : [
            h.div
              .key('settled')
              .attr('data-answer', '')
              .class(styles.settledList)
              .children(...list.flatMap(question => [settledLine(question), ...picturesOf(question)])),
          ]
    const optionsOf = (question: Question) =>
      question.options.map(option => ({
        label: option.label,
        description: option.description ?? null,
        recommended: option.recommended === true,
        preview: option.preview ?? null,
      }))
    const asked = askedOf(model)
    if (asked !== undefined) {
      const draft = draftOf(model, asked.id)
      const words = draft.custom.trim()
      // Several choices are picked, then sent; typed words wait here only after an answer that was refused.
      const sends = !!draft.attachments?.length || asked.multiSelect || (words !== '' && !model.busy)
      const added = (files: ReadonlyArray<globalThis.File>) =>
        QuestionCardMessage.Files({ id: asked.id, threadId: asked.threadId ?? model.thread, action: { _tag: 'Add', files } })
      return h.section
        .attr('data-question', 'open')
        .attr('data-dock-approval', '')
        .attr('data-question-answer', asked.id)
        .onMount(fileInput({}).pipe(Mount.map(added)))
        .dropTarget(fileDrop)
        .on('drop', ({ files }) => added(files))
        .attr('aria-label', 'Question from the agent')
        .class(askCard.card)
        .children(
          ...origin(asked),
          h.div.class(askCard.head).children(
            h.span.class(askCard.mark).attr('aria-hidden', 'true'),
            h.div
              .attr('data-question-prompt', asked.id)
              .class(askCard.question)
              .children(...QuestionAnswer.rich(h, { text: asked.question, label: 'Preview' })),
          ),
          asked.preview !== null && QuestionAnswer.preview(h, { html: asked.preview, label: 'Preview', choice: false }),
          asked.options.length > 0 &&
            h.div
              .key(`choices:${asked.id}`)
              .attr('role', 'group')
              .attr('aria-label', 'Choices')
              .attr('data-ask-choices', '')
              .class(askCard.choices)
              .onMount(AskNumbers({}).pipe(Mount.map(index => QuestionCardMessage.Chose({ id: asked.id, label: asked.options[index]?.label ?? '' }))))
              .children(
                ...optionsOf(asked).flatMap((option, index) => {
                  const noteId = QuestionAnswer.noteId({ id: asked.id, option })
                  return [
                    askChoice(h, {
                      index,
                      label: option.label,
                      hint: option.description === null || noteId !== undefined ? [] : InlineMarkdown(h, option.description),
                      recommended: option.recommended,
                      pressed: draft.selected.includes(option.label),
                      disabled: model.busy || DraftFiles.heldBy(draft) !== '',
                      behind: model.typing && !model.busy,
                    })
                      .key(`choice:${option.label}`)
                      .attr('data-question-choice', option.label)
                      .attr('aria-describedby', noteId)
                      .on('click', QuestionCardMessage.Chose({ id: asked.id, label: option.label })),
                    ...QuestionAnswer.choiceBelow(h, { id: asked.id, option }),
                  ]
                }),
              ),
          filesView(
            h,
            draft,
            action => QuestionCardMessage.Files({ id: asked.id, threadId: asked.threadId ?? model.thread, action }),
            QuestionAnswer.actionClass,
            model.busy,
            asked.id,
          ),
          asked.proposal !== undefined &&
            QuestionAnswer.proposal(h, {
              messageId: asked.proposal.messageId,
              text: QuestionAnswer.wordsOf(asked.proposal),
              busy: model.busy,
              onUseReply: messageId => QuestionCardMessage.UseReply({ id: asked.id, messageId }),
            }),
          h.div.class(askCard.foot).children(
            h.button
              .attr('type', 'button')
              .attr('data-question-skip', asked.id)
              .attr('data-tip', 'The agent continues without an answer')
              .disabled(model.busy)
              .class(askCard.quiet)
              .on('click', QuestionCardMessage.Skipped())
              .children('Skip'),
            sends &&
              h.span.class(askCard.footEnd).children(
                words === '' ? 'Pick any, then' : h.span.attr('data-question-kept', asked.id).children(`“${words}”`),
                h.button
                  .attr('type', 'button')
                  .attr('data-question-submit', asked.id)
                  .disabled(model.busy || !QuestionAnswer.ready(draft, asked.allowCustom))
                  .class(buttonClasses.secondarySm)
                  .on('click', QuestionCardMessage.Submitted())
                  .children('Send'),
              ),
          ),
          ...alert,
        )
    }
    if (docked && model.folded) {
      const active = open[0]
      if (active !== undefined)
        return h.section
          .attr('data-question', 'open')
          .attr('data-question-dock', 'folded')
          .attr('aria-label', open.length === 1 ? 'Question from the agent' : 'Questions from the agent')
          .class(cardClass)
          .children(...head(active, open.length === 1 ? null : `${String(open.length)} waiting`), ...looks)
    }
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
          ...(untitled(question) ? [] : [prompt(question)]),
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
            onFile: action => QuestionCardMessage.Files({ id: question.id, threadId: question.threadId ?? model.thread, action }),
            onUseReply: messageId => QuestionCardMessage.UseReply({ id: question.id, messageId }),
            answer: QuestionCardMessage.Submitted(),
            skip: QuestionCardMessage.Skipped(),
          }),
          ...looks,
          ...alert,
        )
    }
    const allResolved = open.every(each => resolvedOf(model, each))
    const batchItem = (each: Question, index: number) => {
      const draft = draftOf(model, each.id)
      const skipped = model.skipped[each.id] === true
      return h.div
        .key(`question:${each.id}`)
        .attr('data-question-item', each.id)
        .class(styles.batchItem)
        .children(
          ...head(each, `${String(index + 1)} of ${String(open.length)}`),
          ...(untitled(each) ? [] : [prompt(each)]),
          ...(each.preview === null ? [] : [QuestionAnswer.preview(h, { html: each.preview, label: 'Preview', choice: false })]),
          ...(skipped
            ? [h.p.class(styles.skipped).attr('data-question-skipped', each.id).children('Skipped')]
            : [
                QuestionAnswer.fields(h, {
                  id: each.id,
                  threadId: each.threadId ?? model.thread,
                  options: optionsOf(each),
                  multiSelect: each.multiSelect,
                  allowCustom: each.allowCustom,
                  draft,
                  proposal: each.proposal === undefined ? null : { messageId: each.proposal.messageId, text: QuestionAnswer.wordsOf(each.proposal) },
                  busy: model.busy,
                  onChoice: label => QuestionCardMessage.Toggled({ id: each.id, label }),
                  onTyped: text => QuestionCardMessage.Typed({ id: each.id, text }),
                  onFile: action => QuestionCardMessage.Files({ id: each.id, threadId: each.threadId ?? model.thread, action }),
                  onUseReply: messageId => QuestionCardMessage.UseReply({ id: each.id, messageId }),
                }),
              ]),
          h.div.class(styles.footer).children(
            h.button
              .attr('type', 'button')
              .class(styles.action)
              .attr('data-question-skip', each.id)
              .attr('aria-pressed', skipped ? 'true' : undefined)
              .attr('disabled', model.busy ? '' : undefined)
              .on('click', () => QuestionCardMessage.SkippedQuestion({ id: each.id }))
              .children(skipped ? 'Answer instead' : 'Skip'),
          ),
        )
    }
    return h.section
      .attr('data-question', 'open')
      .attr('data-dock-approval', dockRoom)
      .attr('data-question-batch', String(open.length))
      .attr('aria-label', 'Questions from the agent')
      .class(cardClass)
      .children(
        ...settledView(settled),
        ...open.map(batchItem),
        h.div.class(classes(styles.footer, stickyActions)).children(
          h.button
            .attr('type', 'button')
            .class(styles.primary)
            .attr('data-question-submit', open[0]?.id ?? '')
            .attr('disabled', model.busy || !allResolved ? '' : undefined)
            .on('click', () => QuestionCardMessage.Submitted())
            .children(model.busy ? 'Sending…' : 'Submit'),
        ),
        ...looks,
        ...alert,
      )
  },
})

/** Each card reads its own slot's params (`local`): a shared layer would read the first card's questions for all. */
export const QuestionCard = QuestionCardNoDeps.pipe(Component.provide([UploadAnswer.layer, AnswerQuestion.layer, AnswerQuestions.layer], { local: true }))

export default { component: QuestionCard, events: IslandEvents } satisfies IslandModule
