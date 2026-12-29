import { answerPictures, Draft, FileEvent, UploadAnswer, filesView, fileDrop, fileInput, DraftFiles } from '@notrecode/threads/web/answer-files'
import { Command, Component, Mount, Subscription, UiSchema, type View } from '@effect/ui'
import { Html, HtmlCommand } from '@effect/ui/html'
import { css } from '@notrecode/design/css'
import { ImageGallery } from '@notrecode/threads/web/image-gallery-component'
import { IslandEvents, type IslandModule, IslandParams } from '@notrecode/web-plugin'
import { addressMoves } from '@notrecode/web-plugin/address-changes'
import { buttonClasses } from '@notrecode/web-plugin/button-classes'
import { askCard, askChoice, AskNumbers } from '@notrecode/web-plugin/ask-card'
import { KernelClient } from '@notrecode/web-plugin/client'
import { type AskedQuestion, composerAnswers } from '@notrecode/web-plugin/composer-answers'
import { classes, truncate } from '@notrecode/web-plugin/design'
import { iconMasks } from '@notrecode/web-plugin/icons'
import { describeError } from '@notrecode/web-plugin/errors'
import { LiveRead } from '@notrecode/web-plugin/live-read'
import { InlineMarkdown } from '@notrecode/web-plugin/markdown'
import { stackCard, stackIcons } from '@notrecode/web-plugin/stack-card'
import { Context, Effect, Option, Predicate, Result, Schema, Stream } from 'effect'
import { QuestionLine } from '../question-board.ts'
import { Question, QuestionRefused, questionsAnswer, questionsAnswerMany, questionsBatch, questionsPending } from '../question-contracts.ts'
import { QuestionPictures } from '../question-pictures.ts'
import { type PictureOf, QuestionAnswer, stickyActions } from './question-answer.ts'
import { questionLarge } from './question-large.ts'
import { AnswerOverlay, type PressedAnswer } from './answer-overlay.ts'
import { reviewsPanel } from '../ui-metadata.ts'
import { QuestionCall } from './question-call.ts'
import { questionChanges } from './question-changes.ts'
import { QuestionCallRow } from './question-row.ts'
import { ReviewGroup } from './review-group.ts'
import { MockupSet, mockupProps } from './mockup.ts'
import { OverWindow, reviewUrl } from './review-open.ts'
import { ReviewSent } from './review-sent.ts'
import { onPhone, reviewProps, VisualReview } from './visual-review.ts'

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
 *
 * A visual review is looked at where it is asked: the card draws the same window the Questions panel does (`visual-review.ts`)
 * over the whole page, from the question it holds, and closing it or finishing it puts the person back on the thread they
 * pressed Look in — on that Look while the review still waits, on the message box once it is answered. Asked for from
 * elsewhere (an inbox row's Open, a notification: `page.agentloop.review.open`), the page's opener names it in the address
 * bar and this card opens it here, so the same closing leaves the person on that thread (`review-open.ts`).
 *
 * A question opens large in that same window (`question-large.ts`), on the draft the card holds; its pictures open in the
 * messages' own gallery, over the card or over the large question.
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

/** The review open over the thread, in the address bar, its own state (`review-open.ts`): Back and a link read it. */
export { reviewUrl } from './review-open.ts'

/** A review's Look: the focus comes back onto it when the review closes while its question still waits. */
const reviewLook = (id: string) => Html.ref(`QuestionCardReview-${id}`, 'button')
/** The line several waiting reviews fold to: the focus comes back onto it while their lines are folded away. */
const reviewsFold = Html.ref('QuestionCardReviews', 'button')
/** A question's expand button: the focus comes back onto it when the large question closes. */
const largeButton = (id: string) => Html.ref(`QuestionCardLarge-${id}`, 'button')
/** A pressed picture, on the card or in the large question: the focus comes back onto it when the gallery closes. */
const pictureButton = (options: { readonly id: string; readonly index: number; readonly large: boolean }) =>
  Html.ref(`QuestionCardPicture-${options.large ? 'large-' : ''}${options.id}-${String(options.index)}`, 'button')

/**
 * The thread's message box, by the id focus moves to in a thread panel (`id-scope.ts`, which gives the focused tab the
 * plain one, every other tab a suffix): a review's card is gone once every change is answered, so the focus lands where
 * the person writes next. The window and the card fade with the same draw, which may take the slot this island sits in
 * with it, so the caret is put some frames later by the page itself: a press on their way ends the wait, nothing else.
 */
export const FocusMessageBox = Command.make('QuestionCardFocusMessageBox', { args: {} }, () =>
  Effect.sync(() => {
    const page = globalThis.document
    if (page === undefined || globalThis.requestAnimationFrame === undefined) return
    const giveUpAt = globalThis.performance.now() + 2_000
    const messageBox = () => {
      const plain = page.getElementById('message-draft')
      if (plain instanceof HTMLElement) return plain
      return [...page.querySelectorAll<HTMLElement>('[id^="message-draft"]')].find(each => each.offsetParent !== null)
    }
    // The press that closed the review is not the person pressing elsewhere: only a later one ends the wait.
    let stopped = false
    const stop = () => {
      stopped = true
      page.removeEventListener('pointerdown', stop, { capture: true })
      page.removeEventListener('keydown', stop, { capture: true })
    }
    const look = () => {
      if (stopped) return
      if (globalThis.performance.now() > giveUpAt) return stop()
      if (page.querySelector('[data-visual-review], [data-question-window]') !== null) return globalThis.requestAnimationFrame(look)
      const field = messageBox()
      if (field === undefined) return globalThis.requestAnimationFrame(look)
      field.focus()
      if (page.activeElement === field) return stop()
      globalThis.requestAnimationFrame(look)
    }
    page.addEventListener('pointerdown', stop, { capture: true })
    page.addEventListener('keydown', stop, { capture: true })
    look()
  }).pipe(Effect.as(Component.noop)),
)

/** The large question's send, once its window is closed: the card's own form sends every answer. */
export const SubmitForm = Command.make('QuestionCardSubmitForm', { args: {} }, () => Effect.succeed(QuestionCardMessage.Submitted()))

/** The questions this card shows: its call's, or what its place above the composer holds; with the thread's id. */
const formFields = {
  questions: Schema.Array(Question),
  thread: Schema.optionalKey(Schema.String),
  place: Schema.optionalKey(Place),
  panel: Schema.optionalKey(Schema.String),
  /** The call the card is drawn under, so a review it opens answers as that call does: `''` above the composer. */
  call: Schema.optionalKey(Schema.String),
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
  /** "Look" on a visual review: the card draws the review itself, over the whole window, and names it in the address bar. */
  Looked: { id: Schema.String },
  /** The line of several waiting reviews, opened or folded: this device keeps it for the thread. */
  ToggledReviews: {},
  /** "Review all": the thread's reviews in a tab of their own, one after the other. */
  ReviewAll: {},
  /** The review over the window was closed, sent or left: back on the thread it was opened from. */
  ReviewClosed: {},
  /** The review over the window was sent, or heard that the server holds another answer: the card's own read follows it. */
  ReviewChanged: {},
  /** The next review waiting in this thread, by its question id, in the same window. */
  ReviewNext: { id: Schema.String },
  /**
   * The address bar, read again: after Back or Forward, and after the page told its views to read their parameters again
   * (a review asked for from elsewhere names one there). A review this card draws that the address now names opens; one
   * Back no longer names closes. A view restoring its own parameters writes an address it stashed, which may predate the
   * review: that never closes it, the card writes the name back instead.
   */
  ReviewUrl: { review: Schema.String, restored: Schema.Boolean },
  /** The question opened large over the whole window; named in the address bar, so Back closes it. */
  OpenedLarge: { id: Schema.String },
  ClosedLarge: {},
  /** The large question's main button: the next question without an answer, or the answers sent. */
  LargeNext: {},
  LargeSkipped: {},
  /** The address bar's large question, read again as `ReviewUrl` is. */
  LargeUrl: { question: Schema.String, restored: Schema.Boolean },
  /** A picture of a question, opened in the gallery. */
  OpenedPicture: { id: Schema.String, index: Schema.Int },
  SteppedPicture: { delta: Schema.Number },
  ClosedPicture: {},
  /** The gallery's own menu, which a question's picture has none of. */
  Ignored: {},
  /** The focus a command moved. */
  Focused: {},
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

    return { questions: waiting.filter(question => answerPlace(question) === place), thread, place, panel: params['panel'] ?? '', call: '' }
  }
  const questions = yield* AnswerOverlay.drawnRead(client, questionsBatch, { threadId: thread, callId: params['callId'] ?? '' })

  return { questions, thread, call: params['callId'] ?? '' }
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
 * Where a review that closed puts the focus: back on its own Look while the question still waits, on the thread's message
 * box once every change is answered and the card has nothing left to show.
 */
const backOnThread = (model: {
  readonly looking: string
  readonly lookingSent: boolean
  readonly questions: ReadonlyArray<Question>
  readonly reviewsOpen: boolean
  readonly thread: string
}) => {
  const question = findQuestion(model, model.looking)
  if (question !== undefined && OverWindow.any(question)) {
    const folded = OverWindow.review(question) && model.questions.filter(OverWindow.review).length > 1 && !model.reviewsOpen
    return [HtmlCommand.focus(folded ? reviewsFold : reviewLook(question.id), () => QuestionCardMessage.Focused())]
  }
  // A sent review opened from its line in the messages goes back to that line.
  if (question !== undefined && model.lookingSent && ReviewSent.is(question, model.thread))
    return [HtmlCommand.focus(ReviewSent.ref(question.id), () => QuestionCardMessage.Focused())]
  // A phone keeps its keyboard down, as the shell's own focus moves do (`composerFallback`: a phone takes none): the
  // thread is what a review finished on leaves behind there, and the person writes when they choose to.
  return onPhone() ? [] : [FocusMessageBox.make({})]
}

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
  /** The card, and the review it opens: `contents` so the card keeps the slot's own layout, the dialog its top layer. */
  host: css.class({ display: 'contents' }),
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
  expandIcon: css.class({ width: '14px', height: '14px' }),
  /** Level with the first words of the ask card's question, as its mark is. */
  expandAsked: css.class({ $raw: { marginBlock: '-4px', marginInlineEnd: '-6px' }, phone: { $raw: { marginBlock: '-10px' } } }),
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
}

const labelOf = (question: Question) => (question.header === undefined || question.header === '' ? question.question : question.header)

const mergedQuestions = (existing: ReadonlyArray<Question>, incoming: ReadonlyArray<Question>): ReadonlyArray<Question> => {
  if (existing.length === 0) return incoming
  const byId = new Map(incoming.map(question => [question.id, question]))
  const known = new Set(existing.map(question => question.id))
  return [...existing.map(question => byId.get(question.id) ?? question), ...incoming.filter(question => !known.has(question.id))]
}

const draftOf = (model: { readonly drafts: Readonly<Record<string, Draft>> }, id: string): Draft => model.drafts[id] ?? EMPTY_DRAFT

/**
 * What a review's last screen offers next: another one still waiting on the person in the same thread, which opens in the
 * same window: the one asked after it, else the oldest. Never another thread's, which is opened where it was asked.
 */
export const nextReview = (questions: ReadonlyArray<Question>, question: Question): string => {
  const waiting = questions.filter(each => each.id !== question.id && OverWindow.review(each) && each.threadId === question.threadId)
  return (waiting.find(each => each.createdAt > question.createdAt) ?? waiting[0])?.id ?? ''
}

/** The questions this card's form answers, oldest ask first. The timeline card of a thread answers none (`answerPlace`). */
const formOf = (model: { readonly questions: ReadonlyArray<Question>; readonly thread: string; readonly place: typeof Place.Type }) =>
  model.place === 'timeline' && model.thread !== '' ? [] : model.questions.filter(question => answerPlace(question) !== null && !OverWindow.any(question))

/** One question to draw or answer on its own, beside any visual review or mockup the card points at. */
const alone = (model: { readonly questions: ReadonlyArray<Question> }) => model.questions.filter(question => !OverWindow.any(question)).length === 1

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
  /** The call the card is drawn under (`''` above the composer): a review it opens answers in that call's place. */
  callId: Schema.String,
  /** The review this card draws over the whole window, by its question's id; `''` for none. */
  looking: Schema.String,
  /** It was opened from its line once it was sent: closed, the focus goes back onto that line. */
  lookingSent: Schema.Boolean,
  /** How often a review drawn here asked for its questions at once: a send refused for an answer another window gave
   * reads them again, so the person can send what is saved. */
  reviewAsked: Schema.Int,
  /** Several waiting reviews show their lines, not only their number. */
  reviewsOpen: Schema.Boolean,
  /** The question opened large over the window, by its id; `''` for none. */
  large: Schema.String,
  /** The choice whose picture the large question draws; `''` for the picked one. */
  shown: Schema.String,
  /** The picture open in the gallery, and the one the person pressed. */
  picture: Schema.NullOr(Schema.Struct({ id: Schema.String, index: Schema.Int, from: Schema.Int })),
})

/** The question drawn large: one this card's form still answers. */
const largeOf = (model: typeof QuestionCardModel.Type): Question | undefined =>
  model.large === '' ? undefined : formOf(model).find(question => question.id === model.large)

/** The next question of the form without an answer: after this one, else the first before it. */
const nextOpen = (model: typeof QuestionCardModel.Type, id: string): Question | undefined => {
  const open = formOf(model)
  const at = open.findIndex(question => question.id === id)
  return [...open.slice(at + 1), ...open.slice(0, Math.max(0, at))].find(question => !resolvedOf(model, question))
}

/** Large helps where there is something to compare or to look at. */
const opensLarge = (question: Question) =>
  question.options.length > 0 || question.preview !== null || QuestionAnswer.richParts(question.question).some(part => part._tag === 'Html')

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
    readonly call?: string
    /** A guess (`watched`) settled them, not a read: a refused answer takes it back, so the drafts stay for a retry. */
    readonly guessed?: boolean
  },
) => {
  const place = loaded.place ?? model.place
  // The review this card draws stays drawn while it closes, though the question it answered is no longer in what waits:
  // settled then, so the card stops offering its Look and the caret goes to where the person writes next.
  const drawn =
    model.looking === ''
      ? []
      : model.questions.filter(question => question.id === model.looking).map(question => ({ ...question, status: 'answered' as const }))
  const fresh = new Set(loaded.questions.map(question => question.id))
  // A place above the composer drops an answered question: what it holds is only what still waits.
  const questions =
    place === 'timeline'
      ? mergedQuestions(model.questions, loaded.questions)
      : mergedQuestions(
          loaded.questions,
          drawn.filter(question => !fresh.has(question.id)),
        )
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
  return { questions, thread, place, drafts, skipped, panel: loaded.panel ?? model.panel, callId: loaded.call ?? model.callId }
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

/** After Back, Forward or a view restoring its parameters: what the address names over this thread now. */
const addressed = () =>
  addressMoves.pipe(
    Stream.flatMap(move => {
      const { review, question } = reviewUrl.readShared()
      const restored = move === 'restored'
      return Stream.make(QuestionCardMessage.ReviewUrl({ review, restored }), QuestionCardMessage.LargeUrl({ question, restored }))
    }),
  )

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
      callId: '',
      looking: '',
      lookingSent: false,
      reviewAsked: 0,
      reviewsOpen: false,
      large: '',
      shown: '',
      picture: null,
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
        Subscription.make('questions', [$.model.reviewAsked] as const, readCard),
      $.model.thread !== '' && Subscription.make('form', [$.model.thread, $.model.place] as const, watchForm),
      // The address bar under this card: Back or Forward on the thread, and the page telling its views to read their
      // parameters again (a review asked for elsewhere, `review-opener.ts`). A review it names opens here, and one Back
      // no longer names closes here, so either ends on this card's thread and never on another page.
      Subscription.make('review', [] as const, addressed),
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
        reviewsOpen: $.model.loaded && next.thread === $.model.thread ? $.model.reviewsOpen : ReviewGroup.wasOpen(next.thread),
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
      return $.evolve({ shown: label, drafts: { ...$.model.drafts, [id]: draft }, skipped: { ...$.model.skipped, [id]: false } })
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
      // Under the large question a number is that window's own key.
      if (largeOf($.model) !== undefined) return $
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
      const question = findQuestion($.model, id)
      // A review the person sent from this thread opens too, from its line in the messages, as it was sent.
      if (question === undefined || !(OverWindow.any(question) || ($.model.place === 'timeline' && ReviewSent.is(question, $.model.thread)))) return $
      // The address keeps it, so Back closes the review and stays in the thread instead of leaving it. A name a reload or
      // a link left behind goes first: pressing Look opens one review with one step back, never a walk back through them.
      reviewUrl.writeShared({ review: '' })
      reviewUrl.writeShared({ review: id }, 'push')
      return $.evolve({ looking: id, lookingSent: !OverWindow.any(question) })
    },
    ToggledReviews: $ => {
      ReviewGroup.remember($.model.thread, !$.model.reviewsOpen)
      return $.evolve({ reviewsOpen: !$.model.reviewsOpen })
    },
    ReviewAll: $ => $.emit(IslandEvents.OpenPanel({ kind: reviewsPanel.id, params: { thread: $.model.thread } })),
    ReviewClosed: $ => {
      reviewUrl.writeShared({ review: '' })
      return $.evolve({ looking: '', lookingSent: false }).run(...backOnThread($.model))
    },
    ReviewChanged: $ => $.evolve({ reviewAsked: $.model.reviewAsked + 1 }),
    ReviewNext: ($, { id }) => {
      if ($.model.looking === id) return $
      reviewUrl.writeShared({ review: id })
      return $.evolve({ looking: id })
    },
    // The address bar, read again: a review it names that this card draws opens here (an inbox row's Open, a
    // notification), and the one Back no longer names is the one the person went back from, so this card stays on its
    // thread. Another view restoring a stashed address is no press of Back: the review stays open, untouched, with what
    // was typed or marked, and the name goes back into the address it left out.
    ReviewUrl: ($, { review, restored }) => {
      if (review === $.model.looking) return $
      const asked = review === '' || $.model.looking !== '' ? undefined : findQuestion($.model, review)
      if (asked !== undefined && OverWindow.any(asked)) return $.evolve({ looking: review })
      if ($.model.looking === '') return $
      if (restored) {
        reviewUrl.writeShared({ review: $.model.looking })
        return $
      }
      reviewUrl.writeShared({ review: '' })
      return $.evolve({ looking: '', lookingSent: false }).run(...backOnThread($.model))
    },
    OpenedLarge: ($, { id }) => {
      if (!formOf($.model).some(question => question.id === id)) return $
      reviewUrl.writeShared({ question: '' })
      reviewUrl.writeShared({ question: id }, 'push')
      return $.evolve({ large: id, shown: '', picture: null })
    },
    ClosedLarge: $ => {
      const { large } = $.model
      reviewUrl.writeShared({ question: '' })
      return $.evolve({ large: '', shown: '', picture: null }).run(HtmlCommand.focus(largeButton(large), () => QuestionCardMessage.Focused()))
    },
    LargeNext: $ => {
      const question = largeOf($.model)
      if (question === undefined || $.model.busy || !QuestionAnswer.ready(draftOf($.model, question.id), question.allowCustom)) return $
      saveSkip(question.id, false)
      const skipped = { ...$.model.skipped, [question.id]: false }
      const next = nextOpen($.model, question.id)
      reviewUrl.writeShared({ question: next?.id ?? '' })
      const moved = $.evolve({ skipped, large: next?.id ?? '', shown: '', picture: null })
      return next === undefined ? moved.run(SubmitForm.make({}), ...(onPhone() ? [] : [FocusMessageBox.make({})])) : moved
    },
    LargeSkipped: $ => {
      const question = largeOf($.model)
      if (question === undefined || $.model.busy) return $
      if (alone($.model) && formOf($.model).length === 1) {
        reviewUrl.writeShared({ question: '' })
        forgetDraft(question.id)
        return $.evolve({ large: '', shown: '', picture: null, busy: true, error: null }).run(
          AnswerQuestion.make({ id: question.id, draft: EMPTY_DRAFT }),
          ...(onPhone() ? [] : [FocusMessageBox.make({})]),
        )
      }
      saveSkip(question.id, true)
      const skipped = { ...$.model.skipped, [question.id]: true }
      const next = nextOpen($.model, question.id)
      reviewUrl.writeShared({ question: next?.id ?? '' })
      const moved = $.evolve({ skipped, large: next?.id ?? '', shown: '', picture: null })
      return next === undefined ? moved.run(SubmitForm.make({}), ...(onPhone() ? [] : [FocusMessageBox.make({})])) : moved
    },
    LargeUrl: ($, { question, restored }) => {
      const { large } = $.model
      if (question === large) return $
      if (large === '') return formOf($.model).some(each => each.id === question) ? $.evolve({ large: question, shown: '', picture: null }) : $
      if (restored) {
        reviewUrl.writeShared({ question: large })
        return $
      }
      return $.evolve({ large: '', shown: '', picture: null }).run(HtmlCommand.focus(largeButton(large), () => QuestionCardMessage.Focused()))
    },
    OpenedPicture: ($, { id, index }) => $.evolve({ picture: { id, index, from: index } }),
    SteppedPicture: ($, { delta }) => {
      const { picture } = $.model
      const question = picture === null ? undefined : findQuestion($.model, picture.id)
      if (picture === null || question === undefined) return $
      const last = QuestionPictures.of(question).length - 1
      return $.evolve({ picture: { ...picture, index: Math.min(last, Math.max(0, picture.index + delta)) } })
    },
    ClosedPicture: $ => {
      const { picture } = $.model
      if (picture === null) return $
      const pressed = pictureButton({ id: picture.id, index: picture.from, large: largeOf($.model) !== undefined })
      return $.evolve({ picture: null }).run(HtmlCommand.focus(pressed, () => QuestionCardMessage.Focused()))
    },
    Ignored: $ => $,
    Focused: $ => $,
  },
  view: (h, model) => {
    const error = model.error ?? model.readError
    const alert = error === null ? [] : [h.p.attr('role', 'alert').class(styles.alert).children(error)]
    const questions = model.questions.filter(question => !OverWindow.any(question))
    const waiting = model.questions.filter(OverWindow.review)
    const several = waiting.length > 1
    const looks = [...(several ? [] : waiting), ...model.questions.filter(OverWindow.mockup)].map(question =>
      h.div
        .key(`review:${question.id}`)
        .attr('data-question-review', question.id)
        .class(styles.review)
        .children(
          h.span
            .class(styles.reviewLine)
            .children(
              h.span.class(styles.header).children(question.mockup === undefined ? 'Visual review' : 'Mockup'),
              ' ',
              ...InlineMarkdown(h, QuestionLine.of(question.question)),
            ),
          h.button
            .attr('type', 'button')
            .class(styles.action)
            .attr('data-question-look', question.id)
            .ref(reviewLook(question.id))
            .on('click', () => QuestionCardMessage.Looked({ id: question.id }))
            .children('Look'),
        ),
    )
    /**
     * The review this card draws over the whole page, from the question it holds: the same window the Questions panel
     * opens (`visual-review.ts`). It is a portalled dialog in the page's top layer, so a docked stack above the composer
     * or a narrow split pane never clips it, and Close, Escape or Back come back to this card.
     */
    const review = () => {
      const question = model.looking === '' ? undefined : findQuestion(model, model.looking)
      if (question?.mockup !== undefined)
        return MockupSet(h, {
          key: `mockup:${question.id}`,
          props: mockupProps({
            id: question.id,
            title: QuestionLine.of(question.question),
            threadId: question.threadId ?? null,
            callId: model.callId === '' ? null : model.callId,
            mockup: question.mockup,
            open: question.status === 'open',
          }),
          onEmit: { Closed: () => QuestionCardMessage.ReviewClosed(), Changed: () => QuestionCardMessage.ReviewChanged() },
        })
      if (question?.review === undefined) return null
      return VisualReview(h, {
        key: `visual-review:${question.id}`,
        props: reviewProps({
          id: question.id,
          title: QuestionLine.of(question.question),
          threadId: question.threadId ?? null,
          callId: model.callId === '' ? null : model.callId,
          review: question.review,
          open: question.status === 'open',
          next: nextReview(model.questions, question),
          // Sent, it is no longer one of those that wait, and its last screen says what comes next.
          place: several && OverWindow.review(question) ? { at: waiting.indexOf(question) + 1, of: waiting.length } : null,
        }),
        onEmit: {
          Closed: () => QuestionCardMessage.ReviewClosed(),
          Changed: () => QuestionCardMessage.ReviewChanged(),
          Next: ({ id }) => QuestionCardMessage.ReviewNext({ id }),
          // Only a tab lists the thread's reviews.
          Listed: () => undefined,
        },
      })
    }
    /** What a press on a picture of a question does: the gallery opens on it, over the card or over the large question. */
    const pictureOf =
      (question: Question): PictureOf<typeof QuestionCardMessage.Type> =>
      html => {
        const src = QuestionPictures.in(html)[0]?.src
        const index = src === undefined ? -1 : QuestionPictures.of(question).findIndex(picture => picture.src === src)
        if (index < 0) return undefined
        return { index, message: QuestionCardMessage.OpenedPicture({ id: question.id, index }), ref: pictureButton({ id: question.id, index, large: false }) }
      }
    const gallery = () => {
      const question = model.picture === null ? undefined : findQuestion(model, model.picture.id)
      if (model.picture === null || question === undefined) return null
      return ImageGallery(h, {
        key: `gallery:${question.id}`,
        props: {
          images: QuestionPictures.of(question).map(({ name, src }, index) => ({
            uri: `${question.id}:${String(index)}`,
            name,
            src,
            thumb: src,
            number: null,
          })),
          index: model.picture.index,
          menu: null,
        },
        onEmit: {
          Closed: () => QuestionCardMessage.ClosedPicture(),
          Stepped: ({ delta }) => QuestionCardMessage.SteppedPicture({ delta }),
          OpenedMenu: () => QuestionCardMessage.Ignored(),
          PickedMenu: () => QuestionCardMessage.Ignored(),
          ClosedMenu: () => QuestionCardMessage.Ignored(),
          BrokeImage: () => QuestionCardMessage.Ignored(),
        },
      })
    }
    const largeQuestion = largeOf(model)
    /** The question over the whole window, on the same draft as the card's own form. */
    const large = () => {
      if (largeQuestion === undefined) return null
      const form = formOf(model)
      const { id } = largeQuestion
      const threadId = largeQuestion.threadId ?? model.thread
      return questionLarge(h, {
        question: largeQuestion,
        place: form.length > 1 ? { at: form.indexOf(largeQuestion) + 1, of: form.length } : null,
        threadId,
        draft: draftOf(model, id),
        shown: model.shown,
        phone: onPhone(),
        last: nextOpen(model, id) === undefined,
        closed: QuestionCardMessage.ClosedLarge(),
        skip: QuestionCardMessage.LargeSkipped(),
        next: QuestionCardMessage.LargeNext(),
        onChoice: label => QuestionCardMessage.Toggled({ id, label }),
        onTyped: text => QuestionCardMessage.Typed({ id, text }),
        onFile: action => QuestionCardMessage.Files({ id, threadId, action }),
        onPicture: index => QuestionCardMessage.OpenedPicture({ id, index }),
        pictureRef: index => pictureButton({ id, index, large: true }),
        gallery: gallery(),
      })
    }
    /** The card as the slot draws it, with what is open over the page: a review, a large question, a picture. */
    const withReview = (card: View.Input<typeof QuestionCardMessage.Type, any>) =>
      h.div.class(styles.host).children(card, group(), review(), large(), largeQuestion === undefined && gallery())
    const expand = (question: Question, extra?: string) =>
      opensLarge(question) &&
      h.button
        .attr('type', 'button')
        .class(extra === undefined ? styles.fold : classes(styles.fold, extra))
        .attr('data-question-large', question.id)
        .attr('aria-label', 'Open the question large')
        .attr('data-tip', 'Open large')
        .ref(largeButton(question.id))
        .on('click', QuestionCardMessage.OpenedLarge({ id: question.id }))
        .children(h.span.class(classes(iconMasks.expand, styles.expandIcon)).attr('aria-hidden', 'true'))
    /** Several waiting reviews are one line of their own beside the card, whatever else it asks. */
    const group = () =>
      several &&
      ReviewGroup.view(h, {
        questions: waiting,
        open: model.reviewsOpen,
        toggled: QuestionCardMessage.ToggledReviews(),
        all: model.thread === '' ? null : QuestionCardMessage.ReviewAll(),
        look: id => QuestionCardMessage.Looked({ id }),
        foldRef: reviewsFold,
        rowRef: reviewLook,
      })
    const docked = model.place !== 'timeline'
    const cardClass = docked ? classes(stackCard, styles.dock) : styles.card
    // An open form on the composer gets the room of a row waiting on a person, and stays while the bands are folded.
    const dockRoom = model.place === 'composer' && !model.folded ? '' : undefined
    if (formOf(model).length === 0 && several) return withReview(alert.length === 0 ? null : h.div.children(...alert))
    if (formOf(model).length === 0 && looks.length > 0)
      return withReview(
        h.section
          .attr('data-question', 'waiting')
          .attr('aria-label', 'Visual review')
          .class(cardClass)
          .children(...looks, ...alert),
      )
    if (docked && formOf(model).length === 0) return withReview(h.span.attr('data-question-dock', '').attr('hidden', ''))
    const open = formOf(model)
    // A review relayed here and sent from here is the person's to see on their side, not a row of the agent's (`review-sent.ts`).
    if (!docked && open.length === 0 && model.questions.length > 0 && model.questions.every(question => ReviewSent.is(question, model.thread)))
      return withReview(
        h.div.children(...model.questions.map(question => ReviewSent.view(h, { question, opened: QuestionCardMessage.Looked({ id: question.id }) }))),
      )
    // In the messages the questions are told, never answered: their one form is above the composer.
    const row =
      open.length === 0
        ? QuestionCallRow.view(h, {
            model,
            toggled: QuestionCardMessage.ToggledRow(),
            pictureOf: id => {
              const question = findQuestion(model, id)
              return question === undefined ? undefined : pictureOf(question)
            },
          })
        : null
    if (row !== null) return withReview(row)
    // A call still streaming its input, or one that asked nothing, has no question: a card only draws a real one.
    if (questions.length === 0)
      return withReview(
        error === null
          ? h.span.attr('data-question', 'pending').attr('hidden', '')
          : h.section
              .attr('data-question', 'error')
              .class(cardClass)
              .children(...alert),
      )
    const settled = questions.filter(question => question.status !== 'open')
    const prompt = (question: Question) =>
      h.div
        .attr('data-question-prompt', question.id)
        .class(styles.prompt)
        .children(...QuestionAnswer.rich(h, { text: question.question, label: 'Preview', pictureOf: pictureOf(question) }))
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
            .children(h.div.class(styles.lead).children(prompt(question)), h.span.class(styles.trail).children(...place, expand(question), fold())),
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
      if (eyebrow.length === 0 && progress === null && !docked && !opensLarge(question)) return []
      return [
        h.div
          .class(styles.head)
          .children(
            h.span.class(classes(styles.eyebrow, docked && model.folded && styles.foldedEyebrow)).children(...eyebrow),
            h.span.class(styles.trail).children(...place, !(docked && model.folded) && expand(question), ...(docked ? [fold()] : [])),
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
      const picked = asked.multiSelect ? undefined : draft.selected[0]
      // A choice picked in the large question and not sent waits here too.
      const sends = !!draft.attachments?.length || asked.multiSelect || ((words !== '' || picked !== undefined) && !model.busy)
      const kept = words === '' ? picked : `“${words}”`
      const added = (files: ReadonlyArray<globalThis.File>) =>
        QuestionCardMessage.Files({ id: asked.id, threadId: asked.threadId ?? model.thread, action: { _tag: 'Add', files } })
      const answerCard = h.section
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
              .children(...QuestionAnswer.rich(h, { text: asked.question, label: 'Preview', pictureOf: pictureOf(asked) })),
            expand(asked, styles.expandAsked),
          ),
          asked.preview !== null &&
            QuestionAnswer.preview(h, { html: asked.preview, label: 'Preview', choice: false, picture: pictureOf(asked)(asked.preview) }),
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
                    ...QuestionAnswer.choiceBelow(h, { id: asked.id, option, pictureOf: pictureOf(asked) }),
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
                kept === undefined ? 'Pick any, then' : h.span.attr('data-question-kept', asked.id).class(truncate).children(kept),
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
      return withReview(
        looks.length === 0
          ? answerCard
          : [
              answerCard,
              h.section
                .key('review')
                .attr('data-question', 'waiting')
                .attr('aria-label', 'Visual review')
                .class(cardClass)
                .children(...looks),
            ],
      )
    }
    if (docked && model.folded) {
      const active = open[0]
      if (active !== undefined)
        return withReview(
          h.section
            .attr('data-question', 'open')
            .attr('data-question-dock', 'folded')
            .attr('aria-label', open.length === 1 ? 'Question from the agent' : 'Questions from the agent')
            .class(cardClass)
            .children(...head(active, open.length === 1 ? null : `${String(open.length)} waiting`), ...looks),
        )
    }
    const question = questions.length === 1 && open.length === 1 ? open[0] : undefined
    if (question !== undefined) {
      const draft = draftOf(model, question.id)
      const single = h.section
        .attr('data-question', 'open')
        .attr('data-dock-approval', dockRoom)
        .attr('aria-label', 'Question from the agent')
        .class(cardClass)
        .children(
          ...head(question, null),
          ...(untitled(question) ? [] : [prompt(question)]),
          ...(question.preview === null
            ? []
            : [QuestionAnswer.preview(h, { html: question.preview, label: 'Preview', choice: false, picture: pictureOf(question)(question.preview) })]),
          QuestionAnswer.form(h, {
            id: question.id,
            threadId: question.threadId ?? model.thread,
            options: optionsOf(question),
            multiSelect: question.multiSelect,
            allowCustom: question.allowCustom,
            draft,
            pictureOf: pictureOf(question),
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
      return withReview(single)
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
          ...(each.preview === null
            ? []
            : [QuestionAnswer.preview(h, { html: each.preview, label: 'Preview', choice: false, picture: pictureOf(each)(each.preview) })]),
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
                  pictureOf: pictureOf(each),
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
    return withReview(
      h.section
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
              .class(buttonClasses.primary)
              .attr('data-question-submit', open[0]?.id ?? '')
              .attr('disabled', model.busy || !allResolved ? '' : undefined)
              .on('click', () => QuestionCardMessage.Submitted())
              .children(model.busy ? 'Sending…' : 'Submit'),
          ),
          ...looks,
          ...alert,
        ),
    )
  },
})

/** Each card reads its own slot's params (`local`): a shared layer would read the first card's questions for all. */
export const QuestionCard = QuestionCardNoDeps.pipe(Component.provide([UploadAnswer.layer, AnswerQuestion.layer, AnswerQuestions.layer], { local: true }))

export default { component: QuestionCard, events: IslandEvents } satisfies IslandModule
